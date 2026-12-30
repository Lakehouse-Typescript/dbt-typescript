import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DbtRunner } from "../dist/cli/runner.js";
import { StateServiceClient } from "../dist/project/state-service-client.js";
import { DbtError } from "../dist/core/errors.js";
import { executeProjectChecks } from "../dist/checks/runner.js";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { PostgresAdapter } from "../dist/adapter/postgres/postgres-adapter.js";
import { registerAdapter } from "../dist/adapter/registry.js";
import { parseArguments } from "../dist/cli/arguments.js";
import { runCliCommand, runCommand } from "../dist/cli/commands.js";
import { cloneSelectedModels, executeSelectedModels, runDataTests } from "../dist/cli/model-execution.js";
import { TemplateRenderer } from "../dist/compiler/renderer.js";
import { loadProfile } from "../dist/config/profile.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { RunResultsCollector } from "../dist/project/run-results.js";

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-cli-workflows-"));
  const projectDirectory = path.join(root, "project");
  const profilesDirectory = path.join(root, "profiles");
  try {
    await mkdir(path.join(projectDirectory, "models"), { recursive: true });
    await mkdir(path.join(projectDirectory, "macros"), { recursive: true });
    await mkdir(profilesDirectory);
    await writeFile(path.join(projectDirectory, "dbt_project.yml"), "name: workflow\nversion: '1.0'\nconfig-version: 2\nprofile: workflow\n");
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      "workflow:\n  target: dev\n  outputs:\n    dev:\n      type: duckdb\n      path: ./warehouse.duckdb\n      schema: main\n",
    );
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id, 'open' as status union all select 1, 'paid'");
    await writeFile(path.join(projectDirectory, "models", "report.sql"), "select count(*) as total from {{ ref('orders') }}");
    await writeFile(
      path.join(projectDirectory, "models", "schema.yml"),
      "version: 2\nmodels:\n  - name: orders\n    columns:\n      - name: id\n        data_tests: [unique, not_null]\n",
    );
    await writeFile(path.join(projectDirectory, "macros", "cleanup.sql"), "{% macro clean_status(value) %}select '{{ value }}' as status{% endmacro %}");
    const runner = new DbtRunner();
    await run({
      projectDirectory,
      profilesDirectory,
      invoke: (args, overrides = {}) => runner.invoke(args, { projectDirectory, profilesDirectory, ...overrides }),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("routes programmatic help and rejects unknown commands", async (t) => {
  const output = [];
  t.mock.method(console, "log", (message) => output.push(message));
  t.mock.method(console, "error", () => {});
  await fixture(async ({ projectDirectory, profilesDirectory }) => {
    const options = { projectDirectory, profilesDirectory, sendAnonymousUsageStats: false, noVersionCheck: true };
    assert.equal(await runCommand({ ...parseArguments(["run", "--help"]), ...options }), 0);
    assert.match(output.at(-1), /run/i);
    assert.equal(await runCommand({ ...parseArguments(["help", "run"]), ...options }), 0);
    assert.match(output.at(-1), /run/i);
    await assert.rejects(runCommand({ ...parseArguments(["parse"]), ...options, command: "unknown" }), {
      code: "CLI_USAGE",
      message: /Unknown command "unknown"/,
    });
  });
});

test("uses the current project and its profile by default", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ projectDirectory, profilesDirectory }) => {
    const previousProfilesDirectory = process.env.DBT_ENGINE_PROFILES_DIR;
    const previousProjectDirectory = process.env.DBT_ENGINE_PROJECT_DIR;
    const previousDirectory = process.cwd();
    delete process.env.DBT_ENGINE_PROFILES_DIR;
    delete process.env.DBT_ENGINE_PROJECT_DIR;
    try {
      await writeFile(path.join(projectDirectory, "profiles.yml"), await readFile(path.join(profilesDirectory, "profiles.yml")));
      await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id, 'open' as status union all select 2, 'paid'");
      process.chdir(projectDirectory);
      const runner = new DbtRunner();
      for (const args of [["parse"], ["compile", "--select", "report"], ["run"], ["test"], ["show", "--select", "report"], ["docs", "generate"]]) {
        const result = await runner.invoke(args);
        assert.equal(result.exitCode, 0, `${args.join(" ")}: ${result.exception?.message ?? JSON.stringify(result.result)}`);
      }
      const manifest = JSON.parse(await readFile(path.join(projectDirectory, "target", "manifest.json"), "utf8"));
      assert.ok(manifest.nodes["model.workflow.report"]);
    } finally {
      process.chdir(previousDirectory);
      if (previousProfilesDirectory === undefined) delete process.env.DBT_ENGINE_PROFILES_DIR;
      else process.env.DBT_ENGINE_PROFILES_DIR = previousProfilesDirectory;
      if (previousProjectDirectory === undefined) delete process.env.DBT_ENGINE_PROJECT_DIR;
      else process.env.DBT_ENGINE_PROJECT_DIR = previousProjectDirectory;
    }
  });
});

test("routes login status and validates login subcommands without a project", async (t) => {
  const logPath = await mkdtemp(path.join(os.tmpdir(), "dbt-login-logs-"));
  const lines = [];
  t.mock.method(process.stdout, "write", (chunk) => {
    lines.push(String(chunk));
    return true;
  });
  const environment = { DBT_CLOUD_ACCOUNT_HOST: "example.getdbt.com", DBT_CLOUD_TOKEN: "sample-token", DBT_CLOUD_ACCOUNT_ID: "42" };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  try {
    const runner = new DbtRunner();
    const status = await runner.invoke(["login", "status"], { logPath, sendAnonymousUsageStats: false });
    assert.equal(status.exitCode, 0, status.exception?.message);
    assert.ok(lines.some((line) => line.includes("authenticated (via environment variables)")));
    const invalid = await runner.invoke(["login", "unknown"], { logPath, sendAnonymousUsageStats: false });
    assert.equal(invalid.exception.code, "CLI_USAGE");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(logPath, { recursive: true, force: true });
  }
});

test("parses a project when its optional profiles file is absent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-cli-no-profile-"));
  const projectDirectory = path.join(root, "project");
  const profilesDirectory = path.join(root, "missing-profiles");
  try {
    await mkdir(path.join(projectDirectory, "models"), { recursive: true });
    await writeFile(path.join(projectDirectory, "dbt_project.yml"), "name: no_profile\nversion: '1.0'\nconfig-version: 2\nprofile: unavailable\n");
    await writeFile(path.join(projectDirectory, "models", "example.sql"), "select 1 as id\n");
    const result = await new DbtRunner().invoke(["parse"], { projectDirectory, profilesDirectory, sendAnonymousUsageStats: false });
    assert.equal(result.exitCode, 0, result.exception?.message);
    assert.equal(result.exception, undefined);
    await writeFile(path.join(projectDirectory, "models", "example.sql"), "{{ config(materialized='ephemeral') }} select 1 as id");
    const compiled = await new DbtRunner().invoke(["compile", "--inline", "select id from {{ ref('example') }}"], {
      projectDirectory,
      profilesDirectory,
      sendAnonymousUsageStats: false,
    });
    assert.equal(compiled.exitCode, 0, compiled.exception?.message);
    assert.match(compiled.result[0].compiled_code, /__dbt__cte__example/);
    assert.match(compiled.result[0].compiled_code, /select 1 as id/);
    await writeFile(
      path.join(projectDirectory, "models", "sources.yml"),
      "version: 2\nsources:\n  - name: raw\n    database: upstream\n    schema: ingestion\n    tables: [{name: events}]\n",
    );
    const source = await new DbtRunner().invoke(["compile", "--inline", "select * from {{ source('raw', 'events') }}"], {
      projectDirectory,
      profilesDirectory,
      sendAnonymousUsageStats: false,
    });
    assert.equal(source.exitCode, 0, source.exception?.message);
    assert.match(source.result[0].compiled_code, /upstream.*ingestion.*events/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runs local SQL tools when a profile is invalid or its adapter is unavailable", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, profilesDirectory, projectDirectory }) => {
    const profile = path.join(profilesDirectory, "profiles.yml");
    const sql = path.join(projectDirectory, "models", "local.sql");
    await writeFile(path.join(projectDirectory, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\n");
    for (const [contents, executionError] of [
      ["workflow: [unterminated", "INVALID_PROFILE_YAML"],
      [
        "workflow:\n  target: dev\n  outputs:\n    dev:\n      type: unavailablewarehouse\n      schema: main\n      adapter-package: dbt-ts-unavailable-fixture\n",
        "ADAPTER_NOT_FOUND",
      ],
    ]) {
      await writeFile(profile, contents);
      await writeFile(sql, "select  1 as id\n");
      const config = await invoke(["debug", "--config-dir"]);
      assert.equal(config.exitCode, 0, config.exception?.message);
      const formatted = await invoke(["format", "models/local.sql"]);
      assert.equal(formatted.exitCode, 0, formatted.exception?.message);
      assert.notEqual(await readFile(sql, "utf8"), "select  1 as id\n");
      const linted = await invoke(["lint", "--rules", "DBT05", "models/local.sql"]);
      assert.equal(linted.exitCode, 0, linted.exception?.message);
      const run = await invoke(["run", "--select", "local"]);
      assert.equal(run.exception?.code, executionError);
    }
  });
});

test("requires a profile for commands that execute warehouse work", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const options = { profilesDirectory: path.join(projectDirectory, "missing-profiles") };
    for (const args of [
      ["run"],
      ["build"],
      ["test"],
      ["seed"],
      ["snapshot"],
      ["clone"],
      ["show", "--select", "orders"],
      ["run-operation", "clean_status"],
      ["source", "freshness"],
    ]) {
      const result = await invoke(args, options);
      assert.equal(result.exception?.code, "PROFILE_REQUIRED", args.join(" "));
    }
  });
});

test("reports an uninstalled adapter for warehouse commands and debug", async (t) => {
  const messages = [];
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, (message) => messages.push(String(message)));
  t.mock.method(process.stderr, "write", (message) => {
    messages.push(String(message));
    return true;
  });
  await fixture(async ({ invoke, profilesDirectory }) => {
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      "workflow:\n  target: dev\n  outputs:\n    dev:\n      type: uninstalledwarehouse\n      schema: main\n      adapter-package: dbt-ts-adapter-not-installed-fixture\n",
    );
    for (const args of [
      ["run"],
      ["build"],
      ["test"],
      ["seed"],
      ["snapshot"],
      ["clone"],
      ["compile", "--inline", "select 1"],
      ["show", "--inline", "select 1"],
      ["run-operation", "clean_status"],
      ["source", "freshness"],
    ]) {
      const result = await invoke(args);
      assert.equal(result.exception?.code, "ADAPTER_NOT_FOUND", args.join(" "));
      assert.match(result.exception.message, /uninstalledwarehouse/);
    }
    messages.length = 0;
    const debug = await invoke(["debug", "--connection"]);
    assert.equal(debug.exitCode, 1);
    assert.match(messages.join("\n"), /uninstalledwarehouse.*not installed/);
  });
});

test("passes variables through inline queries, operations and documentation", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const output = [];
  t.mock.method(process.stdout, "write", (chunk) => {
    output.push(String(chunk));
    return true;
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    const vars = ["--vars", "{answer: 17, model_name: regional}"];
    await writeFile(path.join(projectDirectory, "models", "regional.sql"), "select {{ var('answer') }} as answer");
    const compiled = await invoke(["compile", "--inline", "select {{ var('answer') }} as answer", ...vars]);
    assert.equal(compiled.exitCode, 0, compiled.exception?.message);
    assert.match(compiled.result[0].compiled_code, /select 17 as answer/);

    const operation = await invoke(["run-operation", "--sql", "create table operation_vars as select {{ var('answer') }} as answer", ...vars]);
    assert.equal(operation.exitCode, 0, operation.exception?.message);
    const shown = await invoke(["show", "--inline", "select answer from operation_vars", "--output", "json", ...vars]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.ok(output.some((line) => line.includes("17")));

    const info = await invoke([
      "show",
      "--inline",
      "select name from {{ info_schema('models') }} where name = '{{ var('model_name') }}'",
      "--output",
      "json",
      ...vars,
    ]);
    assert.equal(info.exitCode, 0, info.exception?.message);
    assert.ok(output.some((line) => line.includes("regional")));
    const docs = await invoke(["docs", "generate", ...vars]);
    assert.equal(docs.exitCode, 0, docs.exception?.message);
    const sql = await readFile(path.join(projectDirectory, "target", "compiled", "workflow", "models", "regional.sql"), "utf8");
    assert.match(sql, /select 17 as answer/);
  });
});

test("renders profile database values into compiled target values", async () => {
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "target_values.sql"), "select '{{ target.database }}' as database_name");
    const result = await invoke(["compile", "--select", "target_values"]);
    assert.equal(result.exitCode, 0, result.exception?.message);
    const compiled = await readFile(path.join(projectDirectory, "target", "compiled", "workflow", "models", "target_values.sql"), "utf8");
    assert.match(compiled, /warehouse/);

    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      "workflow:\n  target: dev\n  outputs:\n    dev:\n      type: duckdb\n      path: ./warehouse.duckdb\n      database: explicit_database\n      schema: main\n",
    );
    const explicitDatabase = await invoke(["compile", "--select", "target_values"]);
    assert.equal(explicitDatabase.exitCode, 0, explicitDatabase.exception?.message);
    const explicitCompiled = await readFile(path.join(projectDirectory, "target", "compiled", "workflow", "models", "target_values.sql"), "utf8");
    assert.match(explicitCompiled, /explicit_database/);
  });
});

test("honors model full refresh settings over command flags", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const model = path.join(projectDirectory, "models", "refresh_override.sql");
    const writeModel = (refresh) => writeFile(model, `{{ config(materialized='incremental', full_refresh=${refresh}) }} select 1 as id`);
    const countRows = async () => {
      const result = await invoke(["show", "--inline", "select count(*) as total from refresh_override"]);
      assert.equal(result.exitCode, 0, result.exception?.message);
      return Number(tables.at(-1)[0].total);
    };
    await writeModel("false");
    assert.equal((await invoke(["run", "--select", "refresh_override"])).exitCode, 0);
    assert.equal((await invoke(["run", "--select", "refresh_override", "--full-refresh"])).exitCode, 0);
    assert.equal(await countRows(), 2);
    await writeModel("true");
    assert.equal((await invoke(["run", "--select", "refresh_override"])).exitCode, 0);
    assert.equal(await countRows(), 1);
  });
});

test("finishes interrupted commands when query cancellation fails", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const controller = new AbortController();
  const createModel = DuckDbAdapter.prototype.createModel;
  let cancellations = 0;
  t.mock.method(DuckDbAdapter.prototype, "cancelActiveQuery", async () => {
    cancellations++;
    throw new Error("cancel unavailable");
  });
  t.mock.method(DuckDbAdapter.prototype, "createModel", async function (options) {
    const result = await createModel.call(this, options);
    controller.abort();
    return result;
  });
  await fixture(async ({ projectDirectory, profilesDirectory }) => {
    const listeners = process.listenerCount("SIGINT");
    const runner = new DbtRunner({ signal: controller.signal });
    const result = await runner.invoke(["run", "--select", "+report", "--threads", "1"], { projectDirectory, profilesDirectory });
    assert.equal(result.exitCode, 2);
    assert.equal(cancellations, 1);
    assert.equal(process.listenerCount("SIGINT"), listeners);
  });
});

test("treats a connection failure during interruption as a stopped command", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const controller = new AbortController();
  const connect = DuckDbAdapter.prototype.connect;
  let interrupted = false;
  t.mock.method(DuckDbAdapter.prototype, "connect", async function (...args) {
    if (!interrupted) {
      interrupted = true;
      controller.abort();
      throw new Error("Connection closed during shutdown");
    }
    return connect.apply(this, args);
  });
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    const listeners = process.listenerCount("SIGINT");
    const runner = new DbtRunner({ signal: controller.signal });
    const stopped = await runner.invoke(["show", "--inline", "select 1 as value"], { projectDirectory, profilesDirectory });
    assert.equal(stopped.exitCode, 2);
    assert.equal(stopped.exception, undefined);
    assert.equal(process.listenerCount("SIGINT"), listeners);
    const next = await invoke(["show", "--inline", "select 2 as value"]);
    assert.equal(next.exitCode, 0, next.exception?.message);
  });
});

test("controls information schema output with environment and command options", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const previous = process.env.DBT_ENGINE_GENERATE_INFO_SCHEMA;
  try {
    await fixture(async ({ invoke, projectDirectory }) => {
      process.env.DBT_ENGINE_GENERATE_INFO_SCHEMA = " no ";
      const disabled = await invoke(["run", "--select", "orders"]);
      assert.equal(disabled.exitCode, 0, disabled.exception?.message);
      await assert.rejects(lstat(path.join(projectDirectory, "target", "info_schema", "v1")), { code: "ENOENT" });

      const enabled = await invoke(["run", "--select", "orders"], { generateInfoSchema: true, infoSchemaDirectory: "custom-info", vars: { region: "west" } });
      assert.equal(enabled.exitCode, 0, enabled.exception?.message);
      assert.ok((await lstat(path.join(projectDirectory, "custom-info", "v1", "dbt.models.parquet"))).isFile());
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_GENERATE_INFO_SCHEMA;
    else process.env.DBT_ENGINE_GENERATE_INFO_SCHEMA = previous;
  }
});

test("builds seeds and snapshots with resource hooks", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const seeds = path.join(projectDirectory, "seeds");
    const snapshots = path.join(projectDirectory, "snapshots");
    await mkdir(seeds);
    await mkdir(snapshots);
    await writeFile(path.join(seeds, "customers.csv"), "id,name\n1,User01\n");
    await writeFile(
      path.join(snapshots, "customer_history.sql"),
      "{% snapshot customer_history %}{{ config(target_schema='main', unique_key='id', strategy='check', check_cols='all') }} select * from {{ ref('customers') }} {% endsnapshot %}",
    );
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      [
        "name: workflow",
        "version: '1.0'",
        "config-version: 2",
        "profile: workflow",
        "seeds:",
        "  workflow:",
        "    +pre_hook: create table if not exists hook_audit (phase varchar)",
        "    +post_hook: insert into hook_audit values ('seed')",
        "snapshots:",
        "  workflow:",
        "    +post_hook: insert into hook_audit values ('snapshot')",
      ].join("\n"),
    );
    const built = await invoke(["build", "--select", "customers", "--select", "customer_history"]);
    assert.equal(built.exitCode, 0, built.exception?.message ?? JSON.stringify(built.result));
    assert.ok(built.result.some((entry) => entry.unique_id === "seed.workflow.customers" && entry.status === "success"));
    assert.ok(
      built.result.some((entry) => entry.unique_id === "snapshot.workflow.customer_history" && entry.status === "success"),
      JSON.stringify(built.result),
    );
    await writeFile(path.join(seeds, "customers.csv"), "id,name\n1,User14\n");
    const rebuilt = await invoke(["build", "--select", "customers", "--select", "customer_history"]);
    assert.equal(rebuilt.exitCode, 0, rebuilt.exception?.message ?? JSON.stringify(rebuilt.result));
    const audit = [];
    t.mock.method(console, "table", (rows) => audit.push(rows));
    const shown = await invoke(["show", "--inline", "select phase, count(*) as total from hook_audit group by phase order by phase"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.deepEqual(
      audit[0].map((row) => [row.phase, Number(row.total)]),
      [
        ["seed", 2],
        ["snapshot", 2],
      ],
    );
  });
});

test("routes SQL formatting and linting through the project runner", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const file = path.join(projectDirectory, "models", "quality.sql");
    await writeFile(file, "select  id, status from {{ ref('orders') }}\n");
    await writeFile(path.join(projectDirectory, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\n");
    const check = await invoke(["format", "--check", "models/quality.sql"]);
    assert.equal(check.exitCode, 1);
    const formatted = await invoke(["format", "models/quality.sql"]);
    assert.equal(formatted.exitCode, 0, formatted.exception?.message);
    assert.notEqual(await readFile(file, "utf8"), "select  id, status from {{ ref('orders') }}\n");
    const linted = await invoke(["lint", "--rules", "DBT01", "models/quality.sql"]);
    assert.equal(linted.exitCode, 1, linted.exception?.message);
    assert.equal(linted.exception, undefined);
  });
});

test("validates command specific options supplied to the runner", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    for (const [command, overrides, message] of [
      ["parse", { adapter: "duckdb" }, /--adapter/],
      ["show", { adapter: "duckdb" }, /requires --inline/],
      ["format", { aiProvider: "wizard" }, /--ai-provider/],
      ["parse", { stateLogFile: "state.log" }, /--log-file/],
      ["parse", { verbose: true }, /--verbose/],
      ["parse", { eventTimeStart: "2025-01-01" }, /--event-time-start/],
      ["parse", { empty: true }, /--empty/],
      ["show", { writeCatalog: true }, /--write-catalog/],
      ["parse", { batchTests: true }, /--batch-tests/],
      ["show", { generateInfoSchema: true }, /--generate-info-schema/],
      ["show", { infoSchemaDirectory: "output" }, /--info-schema-dir/],
      ["parse", { operationSql: "select 1" }, /--sql and --args/],
      ["parse", { outputDirectory: "output" }, /--output-dir/],
      ["parse", { docsNoCompile: true }, /--no-compile/],
      ["docs", { positional: ["generate"], host: "localhost" }, /--host/],
      ["parse", { inline: "select 1" }, /--inline/],
      ["parse", { infoView: "dbt.models" }, /--info/],
      ["show", { infoView: "dbt.models", inline: "select 1" }, /--info by itself/],
      ["parse", { limit: 1 }, /--limit/],
      ["parse", { output: "json" }, /--output/],
      ["parse", { outputKeys: ["name"] }, /--output-keys/],
      ["list", { outputKeys: ["name"] }, /requires --output json/],
      ["list", { output: "json", outputKeys: ["name."] }, /non-empty field names/],
      ["parse", { skipChecks: true }, /--skip-checks/],
      ["parse", { storeFailures: true }, /--store-failures/],
    ]) {
      const result = await invoke([command], overrides);
      assert.equal(result.exception?.code, "CLI_USAGE", `${command}: ${JSON.stringify(overrides)}`);
      assert.match(result.exception.message, message);
    }
  });
});

test("cancels an interrupted command and restores the signal handler", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const execute = DuckDbAdapter.prototype.execute;
  let interrupted = false;
  let cancellations = 0;
  let forcedExit;
  t.mock.method(process, "exit", (status) => {
    forcedExit = status;
  });
  t.mock.method(DuckDbAdapter.prototype, "execute", async function (sql, options) {
    if (!interrupted && sql.includes("interrupt_marker")) {
      interrupted = true;
      process.emit("SIGINT");
      process.emit("SIGINT");
    }
    return execute.call(this, sql, options);
  });
  t.mock.method(DuckDbAdapter.prototype, "cancelActiveQuery", async () => {
    cancellations++;
    throw new Error("Cancellation failed");
  });
  const listeners = process.listenerCount("SIGINT");
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    const args = parseArguments(["show", "--inline", "select 1 as interrupt_marker"]);
    assert.equal(await runCliCommand({ ...args, projectDirectory, profilesDirectory }), 2);
    assert.equal(cancellations, 1);
    assert.equal(forcedExit, 2);
    assert.equal(process.listenerCount("SIGINT"), listeners);
    const next = await invoke(["show", "--inline", "select 2 as value"]);
    assert.equal(next.exitCode, 0, next.exception?.message);
  });
});

test("executes custom materializations and incremental strategies", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(
      path.join(projectDirectory, "macros", "materializations.sql"),
      [
        "{% materialization audited, adapter='duckdb' %}",
        "{% call statement('main') %}create or replace table {{ target_relation }} as {{ sql }}{% endcall %}",
        "{{ return({'relations': [target_relation]}) }}",
        "{% endmaterialization %}",
        "{% macro get_incremental_custom_sql(arg_dict) %}",
        "{{ return('insert into ' ~ arg_dict.target_relation ~ ' (' ~ get_quoted_csv(arg_dict.dest_columns) ~ ') select * from ' ~ arg_dict.temp_relation) }}",
        "{% endmacro %}",
        "{% macro get_incremental_empty_sql(arg_dict) %}{{ return('') }}{% endmacro %}",
        "{% macro get_incremental_invalid_sql(arg_dict) %}{{ get_quoted_csv([42]) }}{% endmacro %}",
        "{% macro get_incremental_invalid_list_sql(arg_dict) %}{{ get_quoted_csv('id') }}{% endmacro %}",
        "{% materialization broken, adapter='duckdb' %}",
        "{% call statement('main') %}select from{% endcall %}",
        "{% endmaterialization %}",
      ].join("\n"),
    );
    await writeFile(path.join(projectDirectory, "models", "audited.sql"), "{{ config(materialized='audited') }} select 42 as id");
    await writeFile(
      path.join(projectDirectory, "models", "custom_incremental.sql"),
      "{{ config(materialized='incremental', incremental_strategy='custom') }} select 1 as id",
    );
    for (const name of ["audited", "custom_incremental", "custom_incremental"]) {
      const result = await invoke(["run", "--select", name]);
      assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
    }
    const shown = await invoke(["show", "--inline", "select count(*) as count from custom_incremental"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    for (const strategy of ["empty", "invalid", "invalid_list"]) {
      const name = "incremental_" + strategy;
      await writeFile(
        path.join(projectDirectory, "models", name + ".sql"),
        "{{ config(materialized='incremental', incremental_strategy='" + strategy + "') }} select 1 as id",
      );
      assert.equal((await invoke(["run", "--select", name])).exitCode, 0);
      const failed = await invoke(["run", "--select", name]);
      assert.notEqual(failed.exitCode, 0);
      assert.ok(failed.result?.some((entry) => entry.status === "error") || failed.exception);
      if (strategy === "invalid_list") {
        const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
        assert.match(results.find((entry) => entry.unique_id === `model.workflow.${name}`).message, /requires a list of column names/);
      }
    }
    await writeFile(path.join(projectDirectory, "models", "broken.sql"), "{{ config(materialized='broken') }} select 1 as id");
    let rollbackAttempts = 0;
    t.mock.method(DuckDbAdapter.prototype, "rollbackTransaction", async () => {
      rollbackAttempts++;
      throw new Error("rollback unavailable");
    });
    const broken = await invoke(["run", "--select", "broken"]);
    assert.notEqual(broken.exitCode, 0);
    assert.equal(rollbackAttempts, 1);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.match(results.find((entry) => entry.unique_id === "model.workflow.broken").message, /syntax error/);
  });
});

test("runs selection, compilation, tests, and stored failures through the CLI", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const parsed = await invoke(["parse"]);
    assert.equal(parsed.exitCode, 0, parsed.exception?.message);
    const listed = await invoke(["list", "--select", "+report", "--output", "json"]);
    assert.equal(listed.exitCode, 0, listed.exception?.message);
    const compiled = await invoke(["compile", "--select", "report"]);
    assert.equal(compiled.exitCode, 0, compiled.exception?.message);
    const run = await invoke(["run", "--select", "orders report"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    const tested = await invoke(["test", "--select", "orders", "--store-failures"]);
    assert.equal(tested.exitCode, 1);
    assert.ok(tested.result.some((entry) => entry.status === "fail"));
    assert.ok(tested.result.some((entry) => entry.status === "pass"));
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8"));
    assert.ok(results.results.some((entry) => entry.status === "fail"));
    const build = await invoke(["build", "--select", "report"]);
    assert.equal(build.exitCode, 0, build.exception?.message);
  });
});

test("excludes individual tests from indirect selection", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    const built = await invoke(["run", "--select", "orders"]);
    assert.equal(built.exitCode, 0, built.exception?.message);
    const passing = await invoke(["test", "--select", "orders", "--exclude", "unique_orders_id"]);
    assert.equal(passing.exitCode, 0, passing.exception?.message ?? JSON.stringify(passing.result));
    assert.deepEqual(
      passing.result.map((entry) => entry.status),
      ["pass"],
    );
    assert.match(passing.result[0].unique_id, /not_null_orders_id/);

    const failing = await invoke(["test", "--select", "orders", "--exclude", "not_null_orders_id"]);
    assert.equal(failing.exitCode, 1);
    assert.deepEqual(
      failing.result.map((entry) => entry.status),
      ["fail"],
    );
    assert.match(failing.result[0].unique_id, /unique_orders_id/);
  });
});

test("deduplicates schemas exposed to end hooks and omits ephemeral models", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const models = path.join(projectDirectory, "models");
    await writeFile(path.join(models, "north.sql"), "{{ config(schema='regional') }} select 1 as id");
    await writeFile(path.join(models, "south.sql"), "{{ config(schema='regional') }} select 2 as id");
    await writeFile(path.join(models, "transient.sql"), "{{ config(materialized='ephemeral', schema='unused') }} select 3 as id");
    await writeFile(path.join(models, "report.sql"), "select count(*) as total from {{ ref('orders') }} cross join {{ ref('transient') }}");
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      "name: workflow\nversion: '1.0'\nconfig-version: 2\nprofile: workflow\n" +
        "on-run-end:\n  - \"create table hook_schemas as select '{{ schemas | join(',') }}' as schemas, {{ database_schemas | length }} as pairs\"\n",
    );
    const result = await invoke(["run", "--select", "+report north south"]);
    assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
    const shown = await invoke(["show", "--inline", "select * from hook_schemas"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.deepEqual(new Set(tables.at(-1)[0].schemas.split(",")), new Set(["main", "main_regional"]));
    assert.equal(Number(tables.at(-1)[0].pairs), 2);
  });
});

test("runs unit tests before models and records failures in build and test results", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const schema = path.join(projectDirectory, "models", "unit_tests.yml");
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id union all select 2 as id");
    await writeFile(path.join(projectDirectory, "models", "report.sql"), "select cast(count(*) as integer) as total from {{ ref('orders') }}");
    const contents = [
      "version: 2",
      "unit_tests:",
      "  - name: counts_orders",
      "    model: report",
      "    given:",
      "      - input: ref('orders')",
      "        rows:",
      "          - id: 1",
      "          - id: 2",
      "    expect:",
      "      rows:",
      "        - total: 2",
    ].join("\n");
    await writeFile(schema, contents);
    const built = await invoke(["build", "--select", "+report"]);
    assert.equal(built.exitCode, 0, built.exception?.message ?? JSON.stringify(built.result));
    assert.ok(built.result.some((entry) => entry.unique_id.startsWith("unit_test.") && entry.status === "pass"));
    const tested = await invoke(["test", "--select", "+report"]);
    assert.equal(tested.exitCode, 0, tested.exception?.message ?? JSON.stringify(tested.result));
    assert.ok(tested.result.some((entry) => entry.unique_id.startsWith("unit_test.") && entry.status === "pass"));
    await writeFile(schema, contents.replace("total: 2", "total: 9"));
    for (const command of ["build", "test"]) {
      const failed = await invoke([command, "--select", "+report"]);
      assert.equal(failed.exitCode, 1, failed.exception?.message ?? JSON.stringify(failed.result));
      assert.ok(failed.result.some((entry) => entry.unique_id.startsWith("unit_test.") && entry.status === "fail"));
      if (command === "build") assert.ok(failed.result.some((entry) => entry.unique_id === "model.workflow.report" && entry.status === "skipped"));
    }
    await writeFile(schema, contents.replace("ref('orders')", "ref('missing')"));
    const invalid = await invoke(["test", "--select", "+report"]);
    assert.equal(invalid.exitCode, 1);
    assert.ok(invalid.result.some((entry) => entry.unique_id.startsWith("unit_test.") && entry.status === "error"));
  });
});

test("stops remaining unit tests on failure and retries skipped tests", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "report.sql"), "select cast(count(*) as integer) as total from {{ ref('orders') }}");
    const schema = path.join(projectDirectory, "models", "unit_tests.yml");
    const definitions = [
      "version: 2",
      "unit_tests:",
      "  - name: a_first",
      "    model: report",
      "    given: [{input: \"ref('orders')\", rows: [{id: 1}]}]",
      "    expect: {rows: [{total: 9}]}",
      "  - name: b_second",
      "    model: report",
      "    given: [{input: \"ref('orders')\", rows: [{id: 2}]}]",
      "    expect: {rows: [{total: 1}]}",
    ].join("\n");
    await writeFile(schema, definitions);
    const failed = await invoke(["test", "--select", "report", "--fail-fast"]);
    assert.equal(failed.exitCode, 1, failed.exception?.message);
    assert.ok(failed.result.some((entry) => entry.unique_id === "unit_test.workflow.a_first" && entry.status === "fail"));
    assert.ok(failed.result.some((entry) => entry.unique_id === "unit_test.workflow.b_second" && entry.status === "skipped"));
    await writeFile(schema, definitions.replace("total: 9", "total: 1"));
    const retried = await invoke(["retry"]);
    assert.equal(retried.exitCode, 0, retried.exception?.message ?? JSON.stringify(retried.result));
    assert.ok(retried.result.some((entry) => entry.unique_id === "unit_test.workflow.a_first" && entry.status === "pass"));
    assert.ok(retried.result.some((entry) => entry.unique_id === "unit_test.workflow.b_second" && entry.status === "pass"));
  });
});

test("handles inline queries, macros, and invalid command options", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    for (const args of [["show", "--inline", "select 42 as answer"], ["run-operation", "clean_status", "--args", "{value: paid}"], ["debug"]]) {
      const result = await invoke(args);
      assert.equal(result.exitCode, 0, args.join(" ") + ": " + result.exception?.message);
    }
    const invalid = await invoke(["run", "--output-keys", "name"]);
    assert.equal(invalid.exitCode, 2);
    assert.equal(invalid.exception.code, "CLI_USAGE");
    const missing = await invoke(["run-operation", "missing_macro"]);
    assert.equal(missing.success, false);
  });
});

test("passes nested values and escaped strings to operation macros", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ projectDirectory, invoke }) => {
    await writeFile(
      path.join(projectDirectory, "macros", "arguments.sql"),
      "{% macro inspect_args(value) %}select 1 as id /* {{ value | tojson }} */{% endmacro %}",
    );
    const value = {
      text: "O'Reilly\\archive",
      values: [true, false, null, 42],
      nested: { name: "orders", "path\\branch": 1, "O'Reilly": 2 },
    };
    const result = await invoke(["run-operation", "inspect_args", "--args", JSON.stringify({ value })]);
    assert.equal(result.exitCode, 0, result.exception?.message);
    const compiled = result.result.find((entry) => entry.unique_id === "macro.workflow.inspect_args").compiled_code;
    const json = /\/\* (.*?) \*\//.exec(compiled)?.[1];
    assert.deepEqual(JSON.parse(json), value);
    for (const invalid of [undefined, Number.POSITIVE_INFINITY, Number.NaN]) {
      const rejected = await invoke(["run-operation", "inspect_args"], { macroArgs: { value: invalid } });
      assert.equal(rejected.exception?.code, "CLI_USAGE");
    }
  });
});

test("validates command options supplied through runner overrides", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ projectDirectory, profilesDirectory }) => {
    const runner = new DbtRunner();
    for (const overrides of [
      { showAllDeprecations: true },
      { connection: true },
      { stateLogFile: "run.log" },
      { verbose: true },
      { eventTimeStart: "2025-01-01", eventTimeEnd: "2025-02-01" },
      { empty: true },
      { writeCatalog: true },
      { batchTests: true },
      { generateInfoSchema: true },
      { infoSchemaDirectory: "out" },
      { configPath: "style.yml" },
    ]) {
      const result = await runner.invoke(["show"], { projectDirectory, profilesDirectory, ...overrides });
      assert.equal(result.exception?.code, "CLI_USAGE", JSON.stringify(overrides));
    }
  });
});

test("validates conflicting options in programmatic commands", async (t) => {
  await fixture(async ({ invoke }) => {
    for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
    for (const [command, options, message] of [
      [["list"], { output: "json", outputKeys: [] }, /non-empty field names/],
      [["list"], { output: "json", outputKeys: ["name..id"] }, /non-empty field names/],
      [["list"], { output: "name", outputKeys: ["name"] }, /requires --output json/],
      [["show"], { infoView: "models", select: "orders" }, /--info/],
      [["show"], { inline: "select * from {{ ref('orders') }}", select: "orders" }, /--inline or --select/],
      [["run-operation", "clean_status"], { select: "orders" }, /does not accept resource selectors/],
      [["run-operation"], { operationSql: "select 1", macroArgs: {} }, /either a macro name/],
      [["run-operation"], { positional: [] }, /requires one macro name/],
    ]) {
      const result = await invoke(command, options);
      assert.equal(result.exception?.code, "CLI_USAGE", JSON.stringify(options));
      assert.match(result.exception.message, message);
    }
  });
});

test("compiles inline SQL with ephemeral references and runs queries in show", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "prepared.sql"), "{{ config(materialized='ephemeral') }} select 7 as id");
    const result = await new DbtRunner().invoke(["compile", "--inline", "select id, 42 as answer from {{ ref('prepared') }}"], {
      projectDirectory,
      profilesDirectory: path.join(projectDirectory, "missing-profiles"),
    });
    assert.equal(result.exitCode, 0, result.exception?.message);
    const inline = result.result.find((entry) => entry.unique_id === "model.workflow.__inline__");
    assert.match(inline.compiled_code, /__dbt__cte__prepared/);
    assert.match(inline.compiled_code, /42 as answer/);
    const shown = await invoke(["show", "--inline", "{% set rows = run_query('select 42 as answer') %}select {{ rows.rows[0].answer }} as answer"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
  });
});

test("connects the warehouse for inline compilation", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    const result = await invoke(["compile", "--inline", "{% set rows = run_query('select 42 as answer') %}select {{ rows.rows[0].answer }} as answer"]);
    assert.equal(result.exitCode, 0, result.exception?.message);
    assert.match(result.result[0].compiled_code, /select 42 as answer/);
  });
});

test("diagnoses project, profile, and warehouse connection settings", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ projectDirectory, profilesDirectory, invoke }) => {
    const profilePath = path.join(profilesDirectory, "profiles.yml");
    const profile = await readFile(profilePath, "utf8");
    const projectPath = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectPath, "utf8");
    assert.equal((await invoke(["debug", "--config-dir"])).exitCode, 0);
    assert.equal((await invoke(["debug", "--connection"])).exitCode, 0);
    await rm(profilePath);
    assert.equal((await invoke(["debug"])).exitCode, 1);
    await writeFile(profilePath, "workflow: [");
    assert.equal((await invoke(["debug"])).exitCode, 1);
    await writeFile(profilePath, profile.replace("./warehouse.duckdb", projectDirectory));
    assert.equal((await invoke(["debug", "--connection"])).exitCode, 1);
    await writeFile(profilePath, profile);
    await writeFile(projectPath, "name: [");
    assert.equal((await invoke(["debug"])).exitCode, 1);
    await writeFile(projectPath, project);
  });
});

test("reports project configuration errors that depend on the selected target", async (t) => {
  const messages = [];
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, (message) => messages.push(String(message)));
  t.mock.method(process.stderr, "write", (message) => {
    messages.push(String(message));
    return true;
  });
  await fixture(async ({ projectDirectory, invoke }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await writeFile(projectFile, project + "models:\n  workflow:\n    +alias: \"{{ 'invalid' | as_number if target.name == 'dev' else 'ok' }}\"\n");
    const result = await invoke(["debug"]);
    assert.equal(result.exitCode, 1);
    assert.match(messages.join("\n"), /Project: [\s\S]*Cannot convert "invalid" to a number/);
  });
});

test("reports missing Git while still checking the project and connection", async (t) => {
  const messages = [];
  const connect = DuckDbAdapter.prototype.connect;
  let connections = 0;
  t.mock.method(DuckDbAdapter.prototype, "connect", async function (...args) {
    connections++;
    return connect.apply(this, args);
  });
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, (message) => messages.push(String(message)));
  t.mock.method(process.stderr, "write", (message) => {
    messages.push(String(message));
    return true;
  });
  const previousPath = process.env.PATH;
  try {
    await fixture(async ({ invoke, projectDirectory }) => {
      process.env.PATH = path.join(projectDirectory, "missing-bin");
      const result = await invoke(["debug"]);
      assert.equal(result.exitCode, 1);
      assert.match(messages.join("\n"), /Git: could not be found/);
      assert.equal(connections, 1);
    });
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
});

test("reports adapter initialization and connection cleanup errors in debug", async (t) => {
  const messages = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(process.stderr, "write", (value) => {
    messages.push(String(value));
    return true;
  });
  t.mock.method(console, "warn", () => {});
  await fixture(async ({ profilesDirectory, invoke }) => {
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      "workflow:\n  target: dev\n  outputs:\n    dev:\n      type: debugfixture\n      schema: main\n",
    );
    for (const [failure, asText] of ["factory", "connect", "execute", "close"].flatMap((stage) => [
      [stage, false],
      [stage, true],
    ])) {
      let closed = false;
      const fail = (message) => {
        if (asText) throw message;
        throw new Error(message);
      };
      registerAdapter(
        "debugfixture",
        () => {
          if (failure === "factory") fail("factory failed");
          const adapter = new DuckDbAdapter();
          adapter.type = "debugfixture";
          adapter.connect = async () => {
            if (failure === "connect") fail("connect failed");
          };
          adapter.execute = async () => {
            if (failure === "execute") fail("execute failed");
            return { columns: [], rows: [], rowCount: 0 };
          };
          adapter.close = async () => {
            closed = true;
            if (failure !== "factory") fail("close failed");
          };
          return adapter;
        },
        { replace: true },
      );
      messages.length = 0;
      const result = await invoke(["debug", "--connection"]);
      assert.equal(result.exitCode, 1, failure);
      assert.equal(closed, failure !== "factory");
      assert.match(messages.join("\n"), new RegExp(`${failure} failed`));
    }
  });
});

test("loads adapters without optional project configuration hooks", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const adapter = new DuckDbAdapter();
  adapter.type = "optionalhooks";
  adapter.setProjectQuotingPolicy = undefined;
  adapter.setProjectFlags = undefined;
  registerAdapter("optionalhooks", () => adapter, { replace: true });

  await fixture(async ({ profilesDirectory, invoke }) => {
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      "workflow:\n  target: dev\n  outputs:\n    dev:\n      type: optionalhooks\n      path: ./warehouse.duckdb\n      schema: main\n",
    );
    const result = await invoke(["parse"]);
    assert.equal(result.exitCode, 0, result.exception?.message);
  });
});

test("resolves remote state selectors and deferred relations for compilation", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const selections = [];
  const deferrals = [];
  t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: true, warnings: [] }));
  t.mock.method(StateServiceClient.prototype, "getStateSelection", async (request) => {
    selections.push(request);
    return new Set(["model.workflow.report"]);
  });
  t.mock.method(StateServiceClient.prototype, "resolveDeferredRelations", async (request) => {
    deferrals.push(request);
    return new Map([["model.workflow.orders", '"production"."orders"']]);
  });
  await fixture(async ({ projectDirectory, invoke }) => {
    const projectPath = path.join(projectDirectory, "dbt_project.yml");
    await writeFile(projectPath, (await readFile(projectPath, "utf8")) + "dbt-cloud:\n  project-id: 123\n");
    const selected = await invoke(["compile", "--select", "state:modified", "--manage-state"]);
    assert.equal(selected.exitCode, 0, selected.exception?.message);
    assert.equal(selections[0].selectorCriteria, "MODIFIED");
    assert.equal(selections[0].projectId, "123");
    await writeFile(
      path.join(projectDirectory, "selectors.yml"),
      "selectors:\n  - name: inner\n    definition: 'state:modified.body'\n  - name: outer\n    definition: 'selector:inner'\n",
    );
    const named = await invoke(["compile", "--selector", "outer", "--manage-state"]);
    assert.equal(named.exitCode, 0, named.exception?.message);
    assert.ok(selections.some((selection) => selection.selectorCriteria === "BODY"));
    const deferred = await invoke(["compile", "--select", "report", "--defer", "--manage-state"]);
    assert.equal(deferred.exitCode, 0, deferred.exception?.message);
    assert.ok(deferrals[0].nodeUniqueIds.includes("model.workflow.orders"));
    const compiled = await readFile(path.join(projectDirectory, "target", "compiled", "workflow", "models", "report.sql"), "utf8");
    assert.match(compiled, /production.*orders/);
    const invalid = await invoke(["compile", "--select", "result:success", "--manage-state"]);
    assert.equal(invalid.exception.code, "STATE_REQUIRED");
  });
});

test("preserves materialization types in remotely deferred references", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: true, warnings: [] }));
  t.mock.method(
    StateServiceClient.prototype,
    "resolveDeferredRelations",
    async (request) => new Map(request.nodeUniqueIds.map((id) => [id, `prod.${id.split(".").at(-1)}`])),
  );
  await fixture(async ({ projectDirectory, invoke }) => {
    const types = ["metric_view", "view", "external", "table_function", "materialized_view", "dictionary", "streaming_table", "table"];
    for (const type of types) {
      const sql = type === "metric_view" ? `{{ config(materialized='${type}') }} select 1 as id` : "select 1 as id";
      await writeFile(path.join(projectDirectory, "models", `resource_${type}.sql`), sql);
    }
    await writeFile(
      path.join(projectDirectory, "models", "resource_configs.yml"),
      ["version: 2", "models:", ...types.slice(1).flatMap((type) => [`  - name: resource_${type}`, `    config: {materialized: ${type}}`])].join("\n"),
    );
    await writeFile(
      path.join(projectDirectory, "models", "types.sql"),
      "select " +
        types.map((type) => `'{{ ref('resource_${type}').type }}' as ${type}`).join(", ") +
        ", '{{ graph.nodes['model.workflow.resource_metric_view'].defer_relation.type | default('missing', true) }}' as deferred_type",
    );
    const result = await invoke(["compile", "--select", "types", "--defer", "--favor-state", "--manage-state"]);
    assert.equal(result.exitCode, 0, result.exception?.message);
    const compiled = await readFile(path.join(projectDirectory, "target", "compiled", "workflow", "models", "types.sql"), "utf8");
    assert.equal(
      compiled.trim(),
      "select 'metric_view' as metric_view, 'view' as view, 'view' as external, 'view' as table_function, 'materialized_view' as materialized_view, 'dictionary' as dictionary, 'streaming_table' as streaming_table, 'table' as table, 'metric_view' as deferred_type",
    );
  });
});

test("ignores missing and unknown relations in remote deferral responses", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: true, warnings: [] }));
  let relation = " ";
  const requests = [];
  t.mock.method(StateServiceClient.prototype, "resolveDeferredRelations", async (request) => {
    requests.push(request);
    return new Map([
      ["model.workflow.unknown", "production.unknown"],
      ["model.workflow.orders", relation],
    ]);
  });
  await fixture(async ({ projectDirectory, invoke }) => {
    await writeFile(path.join(projectDirectory, "models", "temporary.sql"), "select 1 as id");
    await writeFile(
      path.join(projectDirectory, "models", "temporary.yml"),
      "version: 2\nmodels:\n  - name: temporary\n    config:\n      materialized: ephemeral\n",
    );
    for (const remote of [" ", "production.orders"]) {
      relation = remote;
      const result = await invoke(["compile", "--select", "report", "--defer", "--favor-state", "--manage-state"]);
      assert.equal(result.exitCode, 0, result.exception?.message);
      const sql = await readFile(path.join(projectDirectory, "target", "compiled", "workflow", "models", "report.sql"), "utf8");
      if (remote.trim()) assert.match(sql, /production\.orders/);
      else {
        assert.match(sql, /orders/);
        assert.doesNotMatch(sql, /production/);
      }
    }
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.ok(request.nodeUniqueIds.includes("model.workflow.orders"));
      assert.ok(!request.nodeUniqueIds.includes("model.workflow.report"));
      assert.ok(!request.nodeUniqueIds.includes("model.workflow.temporary"));
    }
  });
});

test("runs seeds and SQL models through managed state cache responses", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: true, warnings: [] }));
  const requests = [];
  const confirmations = [];
  let response = { response: "ready_to_execute", ready_to_execute: { request_id: "execute" } };
  for (const method of ["submitValues", "submitEnrichedSQL"]) {
    t.mock.method(StateServiceClient.prototype, method, async (request) => {
      requests.push([method, request]);
      return response;
    });
  }
  t.mock.method(StateServiceClient.prototype, "confirmExecution", async (request) => confirmations.push(request));
  t.mock.method(StateServiceClient.prototype, "recordExecutions", async () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await mkdir(path.join(projectDirectory, "seeds"));
    await writeFile(path.join(projectDirectory, "seeds", "customers.csv"), "id,name\n1,User01\n");
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id");
    const run = async (args) => {
      const result = await invoke([...args, "--manage-state"]);
      assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
    };
    await run(["seed"]);
    await run(["run", "--select", "orders"]);
    assert.deepEqual(new Set(requests.map(([method]) => method)), new Set(["submitValues", "submitEnrichedSQL"]));
    assert.equal(confirmations.length, 2);
    assert.ok(confirmations.every((entry) => entry.request_id === "execute" && entry.failed_to_clone === false));
    response = { response: "skip_execution", skip_execution: { execution_id: "cached" } };
    await run(["seed"]);
    await run(["run", "--select", "orders"]);
    assert.equal(confirmations.length, 2);
    response = { response: "ready_to_clone", ready_to_clone: { request_id: "clone", clone_sqls: ["select 1"] } };
    await run(["seed"]);
    await run(["run", "--select", "orders"]);
    assert.equal(confirmations.filter((entry) => entry.request_id === "clone" && !entry.failed_to_clone).length, 2);
  });
});

test("handles unsupported State versions and authentication failures", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const validation = t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: false, warnings: [] }));
  await fixture(async ({ invoke }) => {
    const unsupported = await invoke(["compile", "--select", "report", "--manage-state"]);
    assert.equal(unsupported.exitCode, 0);
    const deferred = await invoke(["compile", "--select", "report", "--defer", "--manage-state"]);
    assert.equal(deferred.exception.code, "STATE_DEFER_SERVICE_UNAVAILABLE");
    validation.mock.mockImplementation(async () => {
      throw new DbtError("authentication failed", { code: "STATE_SERVICE_AUTH_REJECTED" });
    });
    const rejected = await invoke(["compile", "--select", "report", "--manage-state"]);
    assert.equal(rejected.exception.code, "STATE_SERVICE_AUTH_REJECTED");
    validation.mock.mockImplementation(async () => {
      throw new Error("service unavailable");
    });
    assert.equal((await invoke(["compile", "--select", "report", "--manage-state"])).exitCode, 0);
  });
});

test("continues model and seed execution when State reporting fails", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: true, warnings: [] }));
  const calls = [];
  let response = "submission_error";
  for (const method of ["submitEnrichedSQL", "submitValues"]) {
    t.mock.method(StateServiceClient.prototype, method, async () => {
      calls.push(method);
      if (response === "submission_error") throw "service unavailable";
      if (response === "clone_error")
        return { response: "ready_to_clone", ready_to_clone: { request_id: "clone", clone_sqls: ["select * from missing_state_table"] } };
      return { response: "ready_to_execute", ready_to_execute: { request_id: "execute" } };
    });
  }
  for (const method of ["confirmExecution", "recordExecutions"]) {
    t.mock.method(StateServiceClient.prototype, method, async (request) => {
      calls.push([method, request.failed_to_clone]);
      throw "reporting unavailable";
    });
  }
  await fixture(async ({ invoke, projectDirectory }) => {
    await mkdir(path.join(projectDirectory, "seeds"));
    await writeFile(path.join(projectDirectory, "seeds", "customers.csv"), "id,name\n1,User01\n");
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id");
    for (const scenario of ["submission_error", "execute", "clone_error"]) {
      response = scenario;
      calls.length = 0;
      for (const args of [["seed"], ["run", "--select", "orders"]]) {
        const result = await invoke([...args, "--manage-state"]);
        assert.equal(result.exitCode, 0, `${scenario}: ${result.exception?.message ?? JSON.stringify(result.result)}`);
      }
      const reports = calls.filter(Array.isArray);
      if (scenario === "execute")
        assert.deepEqual(reports, [
          ["confirmExecution", false],
          ["confirmExecution", false],
        ]);
      else assert.equal(reports.filter(([method]) => method === "recordExecutions").length, 2);
      if (scenario === "clone_error") assert.equal(reports.filter(([method, failed]) => method === "confirmExecution" && failed).length, 2);
    }
  });
});

test("includes sources, seeds and view dependencies in State requests", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: true, warnings: [] }));
  const requests = [];
  t.mock.method(StateServiceClient.prototype, "submitEnrichedSQL", async (request) => {
    requests.push(request);
    return { response: "ready_to_execute", ready_to_execute: { request_id: "execute" } };
  });
  t.mock.method(StateServiceClient.prototype, "confirmExecution", async () => {});
  let metadataMode = "available";
  const original = Object.getOwnPropertyDescriptor(DuckDbAdapter.prototype, "getRelationLastModifiedAt");
  Object.defineProperty(DuckDbAdapter.prototype, "getRelationLastModifiedAt", {
    configurable: true,
    value: async () => {
      if (metadataMode === "missing") return undefined;
      if (metadataMode === "error") throw new Error("metadata unavailable");
      return new Date("2025-01-01T00:00:00Z");
    },
  });
  try {
    await fixture(async ({ invoke, projectDirectory }) => {
      await mkdir(path.join(projectDirectory, "seeds"));
      await writeFile(path.join(projectDirectory, "seeds", "customers.csv"), "id,name\n1,User01\n");
      await writeFile(
        path.join(projectDirectory, "models", "sources.yml"),
        "version: 2\nsources:\n  - name: raw\n    schema: main\n    tables:\n      - name: orders\n        identifier: raw_orders\n",
      );
      await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select id from {{ source('raw', 'orders') }}");
      await writeFile(
        path.join(projectDirectory, "models", "report.sql"),
        "select o.id from {{ ref('orders') }} o join {{ ref('customers') }} c on o.id = c.id",
      );
      for (const args of [
        ["run-operation", "--sql", "create table raw_orders as select 1 as id"],
        ["seed"],
        ["run", "--select", "+report", "--manage-state"],
      ]) {
        const result = await invoke(args);
        assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
      }
      const sourceRequest = requests.find((request) => request.dbt_node_state.node_unique_id === "model.workflow.orders");
      const reportRequest = requests.find((request) => request.dbt_node_state.node_unique_id === "model.workflow.report");
      assert.ok(sourceRequest.tables.some((table) => table.kind === "SOURCE" && table.name.includes("raw_orders")));
      assert.ok(reportRequest.tables.some((table) => table.kind === "SEED" && table.name.includes("customers")));
      assert.ok(reportRequest.tables.some((table) => table.kind === "MODEL" && table.name.includes("orders")));
      assert.ok(reportRequest.query_dependencies.some((entry) => entry.query.includes("raw_orders")));
      for (metadataMode of ["missing", "error"]) {
        requests.length = 0;
        const result = await invoke(["run", "--select", "orders", "--manage-state"]);
        assert.equal(result.exitCode, 0, result.exception?.message);
        assert.equal(requests.length, 0, metadataMode);
      }
      metadataMode = "available";
      const table = await invoke(["run-operation", "--sql", "create table untracked_table as select 1 as id"]);
      assert.equal(table.exitCode, 0, table.exception?.message);
      await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select id from untracked_table");
      requests.length = 0;
      const untrackedTable = await invoke(["run", "--select", "orders", "--manage-state"]);
      assert.equal(untrackedTable.exitCode, 0, untrackedTable.exception?.message);
      assert.ok(requests[0].tables.some((table) => table.kind === "UNKNOWN" && table.name.includes("untracked_table")));

      const view = await invoke(["run-operation", "--sql", "create view external_view as select id from untracked_table"]);
      assert.equal(view.exitCode, 0, view.exception?.message);
      await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select id from external_view");
      requests.length = 0;
      const untrackedView = await invoke(["run", "--select", "orders", "--manage-state"]);
      assert.equal(untrackedView.exitCode, 0, untrackedView.exception?.message);
      assert.equal(requests.length, 0);
    });
  } finally {
    if (original) Object.defineProperty(DuckDbAdapter.prototype, "getRelationLastModifiedAt", original);
    else delete DuckDbAdapter.prototype.getRelationLastModifiedAt;
  }
});

test("validates remote State selectors and skips deferral for the current target", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: true, warnings: ["notice"] }));
  const resolve = t.mock.method(StateServiceClient.prototype, "resolveDeferredRelations", async () => new Map());
  const previousTarget = process.env.RUN_CACHE_DEFER_TO;
  const previousProject = process.env.DBT_CLOUD_PROJECT_ID;
  process.env.RUN_CACHE_DEFER_TO = "dev";
  delete process.env.DBT_CLOUD_PROJECT_ID;
  try {
    await fixture(async ({ invoke }) => {
      const missingProject = await invoke(["compile", "--select", "state:modified", "--manage-state"]);
      assert.equal(missingProject.exception.code, "STATE_PROJECT_ID_REQUIRED");
      const localRequired = await invoke(["compile", "--select", "state:modified result:success", "--manage-state"]);
      assert.equal(localRequired.exception.code, "STATE_REQUIRED");
      const sourceStatus = await invoke(["compile", "--select", "state:modified source_status:fresher", "--manage-state"]);
      assert.equal(sourceStatus.exception.code, "STATE_REQUIRED");
      const deferred = await invoke(["compile", "--select", "report", "--defer", "--manage-state"]);
      assert.equal(deferred.exitCode, 0, deferred.exception?.message);
      assert.equal(resolve.mock.callCount(), 0);
    });
  } finally {
    if (previousTarget === undefined) delete process.env.RUN_CACHE_DEFER_TO;
    else process.env.RUN_CACHE_DEFER_TO = previousTarget;
    if (previousProject === undefined) delete process.env.DBT_CLOUD_PROJECT_ID;
    else process.env.DBT_CLOUD_PROJECT_ID = previousProject;
  }
});

test("requires a supported command, enabled State, and a profile for remote deferral", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: true, warnings: [] }));
  await fixture(async ({ invoke, profilesDirectory }) => {
    for (const args of [
      ["list", "--defer", "--manage-state"],
      ["compile", "--defer", "--no-manage-state"],
    ]) {
      const result = await invoke(args);
      assert.equal(result.exception?.code, "CLI_USAGE", args.join(" "));
    }
    await writeFile(path.join(profilesDirectory, "profiles.yml"), "other:\n  target: dev\n  outputs: {}\n");
    const result = await invoke(["compile", "--defer", "--manage-state"]);
    assert.equal(result.exception?.code, "PROFILE_NOT_FOUND");
  });
});

test("resolves State criteria inside nested selector definitions", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(StateServiceClient.prototype, "validateClientVersion", async () => ({ supported: true, warnings: [] }));
  const criteria = [];
  t.mock.method(StateServiceClient.prototype, "getStateSelection", async (request) => {
    criteria.push(request.selectorCriteria);
    return new Set(["model.workflow.report"]);
  });
  await fixture(async ({ projectDirectory, invoke }) => {
    const projectPath = path.join(projectDirectory, "dbt_project.yml");
    await writeFile(projectPath, (await readFile(projectPath, "utf8")) + "dbt-cloud:\n  project-id: 123\n");
    await writeFile(
      path.join(projectDirectory, "selectors.yml"),
      [
        "selectors:",
        "  - name: changed",
        "    definition:",
        "      union:",
        "        - {method: state, value: modified.body}",
        "        - {method: state, value: modified.configs}",
        "  - name: nested",
        "    definition:",
        "      union:",
        "        - {method: selector, value: changed}",
        "        - {method: tag, value: daily}",
        "  - name: results",
        "    definition:",
        "      union:",
        "        - {method: state, value: modified}",
        "        - {method: result, value: success}",
        "  - name: freshness",
        "    definition:",
        "      union:",
        "        - {method: state, value: modified}",
        "        - {method: source_status, value: fresher}",
        "  - name: cycle_a",
        "    definition: 'selector:cycle_b'",
        "  - name: cycle_b",
        "    definition:",
        "      union:",
        "        - 'selector:cycle_a'",
        "        - 'state:modified.body'",
      ].join("\n"),
    );
    const nested = await invoke(["compile", "--selector", "nested", "--manage-state"]);
    assert.equal(nested.exitCode, 0, nested.exception?.message);
    assert.deepEqual(new Set(criteria), new Set(["BODY", "CONFIGS"]));
    for (const selector of ["results", "freshness"]) {
      const result = await invoke(["compile", "--selector", selector, "--manage-state"]);
      assert.equal(result.exception?.code, "STATE_REQUIRED", selector);
    }
    criteria.length = 0;
    const unsupported = await invoke(["compile", "--select", "state:modified.unknown", "--manage-state"]);
    assert.equal(unsupported.exception?.code, "INVALID_SELECTOR");
    assert.deepEqual(criteria, []);
    const cycle = await invoke(["compile", "--selector", "cycle_a", "--manage-state"]);
    assert.equal(cycle.exception?.code, "SELECTOR_CYCLE");
    assert.deepEqual(criteria, ["BODY"]);
  });
});

test("runs SQL operations against the target and validates conflicting options", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    const operation = await invoke(["run-operation", "--sql", "create table operation_rows as select 42 as id"]);
    assert.equal(operation.exitCode, 0, operation.exception?.message);
    const shown = await invoke(["show", "--inline", "select id from operation_rows", "--output", "json"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    for (const args of [
      ["compile", "--inline", "select 1", "--select", "orders"],
      ["show", "--inline", "select 1", "--select", "orders"],
      ["show", "--info", "models", "--inline", "select 1"],
      ["run-operation", "clean_status", "--sql", "select 1"],
      ["run-operation", "clean_status", "--args", "{bad-name: 1}"],
    ]) {
      const invalid = await invoke(args);
      assert.equal(invalid.exitCode, 2, args.join(" "));
    }
  });
});

test("resolves qualified operation macros in installed packages", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const packageRoot = path.join(projectDirectory, "dbt_packages", "operations");
    await mkdir(path.join(packageRoot, "macros"), { recursive: true });
    await writeFile(path.join(packageRoot, "dbt_project.yml"), "name: operations\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(
      path.join(packageRoot, "macros", "write.sql"),
      "{% macro clean_status(value) %}create or replace table package_operation as select '{{ value }}' as status{% endmacro %}",
    );
    const settings = { sendAnonymousUsageStats: false };
    const qualified = await invoke(["run-operation", "operations.clean_status", "--args", "{value: paid}"], settings);
    assert.equal(qualified.exitCode, 0, qualified.exception?.message);
    assert.match(qualified.result.find((entry) => entry.unique_id === "macro.operations.clean_status").compiled_code, /select 'paid' as status/);
    const checked = await invoke(["show", "--inline", "select status from package_operation", "--output", "json"], settings);
    assert.equal(checked.exitCode, 0, checked.exception?.message);
    const missing = await invoke(["run-operation", "missing.clean_status"], settings);
    assert.equal(missing.exception?.code, "MACRO_NOT_FOUND");
  });
});

test("closes the target after operation rendering and execution errors", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const close = DuckDbAdapter.prototype.close;
  let closes = 0;
  t.mock.method(DuckDbAdapter.prototype, "close", async function () {
    closes++;
    return close.call(this);
  });
  await fixture(async ({ invoke }) => {
    const empty = await invoke(["run-operation", "--sql", "{{ '' }}"]);
    assert.equal(empty.exception?.code, "EMPTY_RUN_OPERATION");
    const render = await invoke(["run-operation", "--sql", "{{ exceptions.raise_compiler_error('render failed') }}"]);
    assert.match(render.exception?.message, /render failed/);
    const execute = await invoke(["run-operation", "--sql", "select * from nonexistent_operation_table"]);
    assert.match(execute.exception?.message, /nonexistent_operation_table/);
    const show = await invoke(["show", "--inline", "select * from nonexistent_show_table"]);
    assert.match(show.exception?.message, /nonexistent_show_table/);
    assert.equal(closes, 4);
  });
});

test("validates state explain positional arguments", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    for (const args of [
      ["state", "unknown"],
      ["state", "explain", "extra"],
    ]) {
      const result = await invoke(args);
      assert.equal(result.exception?.code, "CLI_USAGE");
    }
  });
});

test("writes catalogs for selected resources during parse, compile, and run", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const catalogPath = path.join(projectDirectory, "target", "catalog.json");
    for (const command of ["parse", "compile", "run"]) {
      const result = await invoke([command, ...(command === "parse" ? [] : ["--select", "orders"]), "--write-catalog"]);
      assert.equal(result.exitCode, 0, command + ": " + result.exception?.message);
      const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
      assert.ok(catalog.nodes);
      if (command === "run") assert.ok(catalog.nodes["model.workflow.orders"]);
    }
    const invalid = await invoke(["test", "--write-catalog"]);
    assert.equal(invalid.exception.code, "CLI_USAGE");
  });
});

test("evaluates data test thresholds and stores failures as views", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const tests = path.join(projectDirectory, "tests");
    await mkdir(tests);
    await writeFile(
      path.join(tests, "warning_rows.sql"),
      "{{ config(severity='warn', warn_if='> 1', store_failures_as='view', schema='audit', sql_header='-- test header') }}\nselect 1 as id union all select 2",
    );
    await writeFile(
      path.join(tests, "threshold_rows.sql"),
      "{{ config(error_if='> 2', warn_if='> 0', fail_calc='sum(amount)', limit=1) }}\nselect 1 as amount union all select 2",
    );
    await writeFile(path.join(tests, "passing_rows.sql"), "{{ config(store_failures_as='ephemeral') }}\nselect 1 as id where false");
    const result = await invoke(["test", "--select", "warning_rows threshold_rows passing_rows", "--fail-fast"]);
    assert.equal(result.exitCode, 0, result.exception?.message);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    const byName = (name) => results.find((entry) => entry.unique_id === "test.workflow." + name);
    assert.equal(byName("warning_rows").status, "warn");
    assert.match(byName("warning_rows").adapter_response.stored_failures_relation, /audit.*warning_rows/);
    assert.equal(byName("threshold_rows").status, "warn");
    assert.equal(byName("threshold_rows").adapter_response.failures, 1);
    assert.equal(byName("passing_rows").status, "pass");
  });
});

test("records a failing data test when fail fast is disabled", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const tests = path.join(projectDirectory, "tests");
    await mkdir(tests);
    await writeFile(path.join(tests, "failing_rows.sql"), "select 1 as id");

    const result = await invoke(["test", "--select", "failing_rows"]);
    assert.equal(result.exitCode, 1, result.exception?.message);
    const artifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8"));
    assert.equal(artifact.results.find((entry) => entry.unique_id === "test.workflow.failing_rows").status, "fail");
  });
});

test("exposes stored failure schemas and results to the end hook", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const tests = path.join(projectDirectory, "tests");
    await mkdir(tests);
    await writeFile(path.join(tests, "warning_rows.sql"), "{{ config(severity='warn', store_failures_as='table', schema='audit') }} select 1 as id");
    const endHook = "insert into hook_audit values ('{{ schemas | join(',') }}', {{ database_schemas | length }}, {{ results | length }})";
    await writeFile(
      path.join(projectDirectory, "dbt_project.yml"),
      "name: workflow\nversion: '1.0'\nconfig-version: 2\nprofile: workflow\n" +
        "on-run-start:\n  - create table if not exists hook_audit (schemas varchar, pairs integer, results integer)\n" +
        "on-run-end:\n  - " +
        JSON.stringify(endHook) +
        "\n",
    );
    const tested = await invoke(["test", "--select", "warning_rows"]);
    assert.equal(tested.exitCode, 0, tested.exception?.message);
    const shown = await invoke(["show", "--inline", "select * from hook_audit"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.equal(tables[0][0].pairs, 2);
    assert.equal(tables[0][0].results, 1);
    assert.deepEqual(tables[0][0].schemas.split(","), ["main", "main_audit"]);
  });
});

test("exposes default and configured stored failure locations to end hooks", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const tests = path.join(projectDirectory, "tests");
    await mkdir(tests);
    await writeFile(path.join(tests, "default_rows.sql"), "{{ config(severity='warn', store_failures_as='table') }} select 1 as id");
    await writeFile(
      path.join(tests, "configured_rows.sql"),
      "{{ config(severity='warn', store_failures_as='table', schema='audit', database='warehouse') }} select 1 as id",
    );
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    const hook =
      "create table hook_locations as select '{{ schemas | join(',') }}' as schemas, " +
      "'{% if database_schemas is defined %}{{ database_schemas | tojson }}{% else %}[]{% endif %}' as locations";
    await writeFile(projectFile, project + "\non-run-end:\n  - " + JSON.stringify(hook) + "\n");
    const result = await invoke(["test", "--select", "default_rows configured_rows"]);
    assert.equal(result.exitCode, 0, result.exception?.message);
    assert.deepEqual(
      result.result.map((entry) => entry.status),
      ["warn", "warn"],
    );
    const shown = await invoke(["show", "--inline", "select * from hook_locations"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    const [{ schemas, locations }] = tables.at(-1);
    assert.deepEqual(new Set(schemas.split(",")), new Set(["main", "main_dbt_test__audit", "main_audit"]));
    assert.deepEqual(
      new Set(JSON.parse(locations).map((entry) => JSON.stringify(entry))),
      new Set([JSON.stringify(["warehouse", "main"]), JSON.stringify(["warehouse", "main_dbt_test__audit"]), JSON.stringify(["warehouse", "main_audit"])]),
    );
  });
});

test("runs project hooks for builds and skips them for compile and documentation", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    const hook = "create or replace table docs_hook_audit as select 1 as count";
    await writeFile(projectFile, project + "\non-run-end:\n  - " + JSON.stringify(hook) + "\n");

    const compiled = await invoke(["compile"]);
    assert.equal(compiled.exitCode, 0, compiled.exception?.message);
    const docs = await invoke(["docs", "generate"]);
    assert.equal(docs.exitCode, 0, docs.exception?.message);
    const shown = await invoke(["show", "--inline", "select count(*)::integer as count from information_schema.tables where table_name = 'docs_hook_audit'"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.deepEqual(tables.at(-1), [{ count: 0 }]);
    const run = await invoke(["run", "--select", "orders"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    assert.equal((await invoke(["show", "--inline", "select * from docs_hook_audit"])).exitCode, 0);
    assert.deepEqual(tables.at(-1), [{ count: 1 }]);
  });
});

test("queries project and runtime information schema through show", async (t) => {
  for (const method of ["warn", "error", "table"]) t.mock.method(console, method, () => {});
  const output = [];
  t.mock.method(console, "log", () => {});
  t.mock.method(process.stdout, "write", (chunk) => {
    output.push(String(chunk));
    return true;
  });
  await fixture(async ({ invoke }) => {
    const run = await invoke(["run", "--select", "orders"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    const models = await invoke(["show", "--info", "models", "--limit", "1", "--output", "json"]);
    assert.equal(models.exitCode, 0, models.exception?.message);
    assert.ok(output.some((line) => line.includes("orders") || line.includes("report")));
    output.length = 0;
    const inline = await invoke(["show", "--inline", "select name from {{ info_schema('models') }} where name = 'orders'", "--output", "json"]);
    assert.equal(inline.exitCode, 0, inline.exception?.message);
    assert.ok(output.some((line) => line.includes("orders")));
    const runtime = await invoke(["show", "--info", "dbt_rt.run_results", "--output", "json"]);
    assert.equal(runtime.exitCode, 0, runtime.exception?.message);
    for (const args of [
      ["show", "--info", "missing"],
      ["show", "--info", "other.models"],
      ["show", "--info", "models", "--select", "orders"],
      ["show", "--inline", "select * from {{ info_schema('missing') }}"],
    ]) {
      const result = await invoke(args);
      assert.equal(result.success, false, args.join(" "));
    }
  });
});

test("queries project information schema without a warehouse profile", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const output = [];
  t.mock.method(process.stdout, "write", (chunk) => {
    output.push(String(chunk));
    return true;
  });
  await fixture(async ({ invoke, profilesDirectory }) => {
    await rm(path.join(profilesDirectory, "profiles.yml"));
    const models = await invoke(["show", "--info", "dbt.models", "--limit", "1", "--output", "json"]);
    assert.equal(models.exitCode, 0, models.exception?.message);
    assert.ok(output.some((line) => line.includes("model.workflow.orders") || line.includes("model.workflow.report")));
    output.length = 0;
    const inline = await invoke(["show", "--inline", "select name from {{ info_schema('models') }} where name = 'orders'", "--output", "json"]);
    assert.equal(inline.exitCode, 0, inline.exception?.message);
    assert.ok(output.some((line) => line.includes('"name": "orders"')));
    assert.equal(inline.result[0].status, "success");
  });
});

test("reports invalid show output, limits, and empty information schema queries", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const output = [];
  t.mock.method(process.stdout, "write", (chunk) => {
    output.push(String(chunk));
    return true;
  });
  await fixture(async ({ invoke }) => {
    for (const args of [
      ["show", "--info", "models"],
      ["show", "--inline", "select name from {{ info_schema('models') }}"],
      ["show", "--select", "orders"],
    ]) {
      const result = await invoke(args, { output: "invalid" });
      assert.equal(result.exception?.code, "CLI_USAGE", args.join(" "));
      assert.match(result.exception.message, /Unsupported show output/);
    }
    const limit = await invoke(["show", "--info", "models"], { limit: -1 });
    assert.equal(limit.exception?.code, "CLI_USAGE");
    const empty = await invoke(["show", "--inline", "{% if false %}{{ info_schema('models') }}{% endif %}"]);
    assert.equal(empty.exception?.code, "EMPTY_QUERY");
    const noRows = await invoke(["show", "--inline", "select 1 as id where false"]);
    assert.equal(noRows.exitCode, 0, noRows.exception?.message);
    assert.ok(output.some((line) => line.includes("(no rows)")));
  });
});

test("runs and previews Python models against DuckDB", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const output = [];
  t.mock.method(process.stdout, "write", (chunk) => {
    output.push(String(chunk));
    return true;
  });
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    const interpreter = path.join(projectDirectory, "python-stub");
    await writeFile(
      interpreter,
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const config = JSON.parse(fs.readFileSync(process.argv[4], 'utf8'));",
        "fs.copyFileSync(config.refs[0][1], config.outputPath);",
      ].join("\n"),
      { mode: 0o700 },
    );
    const profilePath = path.join(profilesDirectory, "profiles.yml");
    const profile = await readFile(profilePath, "utf8");
    await writeFile(profilePath, profile + `      python_interpreter: ${JSON.stringify(interpreter)}\n`);
    await writeFile(path.join(projectDirectory, "models", "python_orders.py"), "def model(dbt, session):\n    return dbt.ref('orders')\n");
    const run = await invoke(["run", "--select", "+python_orders", "--no-write-index"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    assert.ok(run.result.some((entry) => entry.unique_id === "model.workflow.python_orders" && entry.status === "success"));
    const preview = await invoke(["show", "--select", "python_orders", "--output", "json"]);
    assert.equal(preview.exitCode, 0, preview.exception?.message);
    assert.ok(output.some((line) => line.includes('"status": "open"')));
    const query = await invoke(["show", "--inline", "select count(*) as count from python_orders", "--output", "json"]);
    assert.equal(query.exitCode, 0, query.exception?.message);
  });
});

test("preserves Python preview failures when cleanup also fails", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const submissions = [];
  const drops = [];
  t.mock.method(DuckDbAdapter.prototype, "createPythonModel", async (options) => {
    submissions.push(options);
    throw new Error("Python submission failed");
  });
  t.mock.method(DuckDbAdapter.prototype, "dropRelation", async (relation) => {
    drops.push(relation);
    throw new Error("Preview cleanup failed");
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "python_orders.py"), "def model(dbt, session):\n    return dbt.ref('orders')\n");
    const preview = await invoke(["show", "--select", "python_orders", "--output", "json"]);
    assert.equal(preview.exitCode, 2);
    assert.match(preview.exception.message, /Python submission failed/);
    assert.equal(submissions.length, 1);
    assert.deepEqual(drops, [submissions[0].outputRelation]);
    assert.match(drops[0].identifier, /^__dbt_show_python_/);
  });
});

test("previews incremental Python models using the model and runner refresh settings", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stdout, "write", () => true);
  const submissions = [];
  t.mock.method(DuckDbAdapter.prototype, "createPythonModel", async function (options) {
    submissions.push(options);
    await this.execute(`CREATE TABLE ${this.renderRelation(options.outputRelation)} AS SELECT 42 AS id`);
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    const models = path.join(projectDirectory, "models");
    const sql = path.join(models, "python_orders.sql");
    const properties = path.join(models, "python_schema.yml");
    await writeFile(sql, "select 1 as id");
    await writeFile(properties, "version: 2\nmodels:\n  - name: python_orders\n    config: {materialized: incremental}\n");
    const initial = await invoke(["run", "--select", "python_orders", "--no-write-index"]);
    assert.equal(initial.exitCode, 0, initial.exception?.message);
    await rm(sql);
    await writeFile(path.join(models, "python_orders.py"), "def model(dbt, session):\n    return dbt.ref('orders')\n");
    for (const [fullRefresh, runnerRefresh, incremental] of [
      [undefined, false, true],
      [undefined, true, false],
      [false, true, true],
      [true, false, false],
    ]) {
      const config = { materialized: "incremental", ...(fullRefresh === undefined ? {} : { full_refresh: fullRefresh }) };
      await writeFile(properties, "version: 2\nmodels:\n  - name: python_orders\n    config: " + JSON.stringify(config) + "\n");
      const preview = await invoke(["show", "--select", "python_orders"], { fullRefresh: runnerRefresh });
      assert.equal(preview.exitCode, 0, preview.exception?.message);
      assert.equal(submissions.at(-1).isIncremental, incremental);
    }
  });
});

test("preserves Python model results when staging cleanup fails", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const dropRelation = DuckDbAdapter.prototype.dropRelation;
  const drops = [];
  let failSubmission = false;
  t.mock.method(DuckDbAdapter.prototype, "createPythonModel", async function (options) {
    if (failSubmission) throw new Error("Python submission failed");
    await this.execute(`CREATE TABLE ${this.renderRelation(options.outputRelation)} AS SELECT 42 AS id`);
  });
  t.mock.method(DuckDbAdapter.prototype, "dropRelation", async function (relation, ...args) {
    if (relation.identifier.startsWith("__dbt_python_")) {
      drops.push(relation.identifier);
      throw new Error("Staging cleanup failed");
    }
    return dropRelation.call(this, relation, ...args);
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "python_orders.py"), "def model(dbt, session):\n    return dbt.ref('orders')\n");
    const success = await invoke(["run", "--select", "python_orders"]);
    assert.equal(success.exitCode, 0, success.exception?.message ?? JSON.stringify(success.result));
    failSubmission = true;
    const failure = await invoke(["run", "--select", "python_orders"]);
    assert.notEqual(failure.exitCode, 0);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.match(results[0].message, /Python submission failed/);
    assert.equal(drops.length, 2);
  });
});

test("clones state relations into the current schema and skips existing targets", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    const profileFile = path.join(profilesDirectory, "profiles.yml");
    const profile = await readFile(profileFile, "utf8");
    await writeFile(profileFile, profile.replace("schema: main", "schema: archive"));
    const run = await invoke(["run", "--select", "orders report"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    const state = path.join(projectDirectory, "state");
    await mkdir(state);
    await writeFile(path.join(state, "manifest.json"), await readFile(path.join(projectDirectory, "target", "manifest.json")));
    await writeFile(profileFile, profile);
    const cloned = await invoke(["clone", "--state", state, "--select", "orders report"]);
    assert.equal(cloned.exitCode, 0, cloned.exception?.message);
    assert.equal(cloned.result.filter((entry) => entry.status === "success").length, 2);
    const repeated = await invoke(["clone", "--state", state, "--select", "orders report"]);
    assert.equal(repeated.exitCode, 0, repeated.exception?.message);
    assert.equal(repeated.result.filter((entry) => entry.status === "no-op").length, 2);
    const manifestPath = path.join(state, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    delete manifest.nodes["model.workflow.orders"];
    manifest.nodes["model.workflow.report"].alias = "missing_report";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const missingSource = await invoke(["clone", "--state", state, "--select", "orders report", "--full-refresh"]);
    assert.equal(missingSource.success, false);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.ok(results.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "no-op"));
    assert.ok(results.some((entry) => entry.unique_id === "model.workflow.report" && entry.status === "error"));
    const missing = await invoke(["clone"]);
    assert.equal(missing.success, false);
  });
});

test("queues clone workers behind the adapter concurrency limit", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ projectDirectory, profilesDirectory }) => {
    const project = await loadProject(projectDirectory);
    const profile = await loadProfile(project, { profilesDirectory, threads: 3 });
    const discovered = await discoverProject(project, { partialParse: false });
    const args = parseArguments(["clone", "--state", projectDirectory, "--select", "orders report"]);
    args.stateRelations = new Map(
      ["orders", "report"].map((name) => [`model.workflow.${name}`, { relation: { schema: "archive", identifier: name }, type: "table" }]),
    );
    const adapter = new DuckDbAdapter();
    adapter.maxConcurrentNodeLimit = 3;
    adapter.relationExists = async (relation) => relation.schema === "archive";
    let active = 0;
    let peak = 0;
    adapter.createModel = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
    };
    const runResults = new RunResultsCollector(project, "clone", {}, false, "duckdb");
    assert.equal(await cloneSelectedModels({ args, project, profile, adapter, discovered, runResults }), 2);
    assert.equal(peak, 1);
    assert.deepEqual(
      runResults.results.map((entry) => entry.status),
      ["success", "success"],
    );
  });
});

test("runs resource hooks and skips dependent models after a failure", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const orders = path.join(projectDirectory, "models", "orders.sql");
    await writeFile(
      orders,
      [
        `{{ config(pre_hook="create table if not exists audit (id integer)", post_hook="insert into audit values (1)") }}`,
        "select 1 as id, 'open' as status",
      ].join("\n"),
    );
    const successful = await invoke(["run", "--select", "orders"]);
    assert.equal(successful.exitCode, 0, successful.exception?.message);
    const table = [];
    t.mock.method(console, "table", (rows) => table.push(rows));
    const audit = await invoke(["show", "--inline", "select count(*) as count from audit"]);
    assert.equal(audit.exitCode, 0, audit.exception?.message);
    assert.equal(table[0][0].count, 1);

    await writeFile(orders, "select missing_column from missing_table");
    const failed = await invoke(["run", "--select", "+report", "--threads", "1"]);
    assert.equal(failed.success, false);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.ok(results.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "error"));
    assert.ok(results.some((entry) => entry.unique_id === "model.workflow.report" && entry.status === "skipped"));
    await writeFile(orders, "select 1 as id, 'fixed' as status");
    const retried = await invoke(["retry"]);
    assert.equal(retried.exitCode, 0, retried.exception?.message);
    const retryResults = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.ok(retryResults.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "success"));
    assert.ok(retryResults.some((entry) => entry.unique_id === "model.workflow.report" && entry.status === "success"));
  });
});

test("runs project hooks with result context and records failed start hooks", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await writeFile(
      projectFile,
      project +
        "\non-run-start:\n  - create table if not exists hook_audit (phase varchar, count integer)" +
        "\non-run-end:\n  - \"insert into hook_audit values ('end', {{ results | length }})\"\n",
    );
    const run = await invoke(["run", "--select", "orders"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    const audit = await invoke(["show", "--inline", "select phase, count from hook_audit"]);
    assert.equal(audit.exitCode, 0, audit.exception?.message);
    assert.deepEqual(tables[0][0], { phase: "end", count: 1 });

    await writeFile(projectFile, project + "\non-run-start:\n  - select * from missing_hook_table\n");
    const failed = await invoke(["run", "--select", "orders"]);
    assert.equal(failed.success, false);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.ok(results.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "skipped"));
  });
});

test("records failed end hooks after a model failure and skips later hooks", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await writeFile(projectFile, project + "\non-run-end:\n  - select * from missing_end_hook\n  - select 2\n");
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select * from missing_model_table");
    const run = await invoke(["run", "--select", "orders"]);
    assert.notEqual(run.exitCode, 0);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.ok(results.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "error"));
    assert.ok(results.some((entry) => entry.status === "error" && entry.message?.includes("Secondary error")));
    assert.ok(results.some((entry) => entry.unique_id.startsWith("operation.") && entry.status === "skipped"));
  });
});

test("records selected unit tests as skipped when the start hook fails", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await writeFile(projectFile, project + "\non-run-start:\n  - select * from missing_start_hook\n");
    await writeFile(
      path.join(projectDirectory, "models", "unit.yml"),
      [
        "version: 2",
        "unit_tests:",
        "  - name: report_total",
        "    model: report",
        "    given:",
        "      - input: ref('orders')",
        "        rows: [{id: 1}]",
        "    expect:",
        "      rows: [{total: 1}]",
      ].join("\n"),
    );
    const result = await invoke(["build", "--select", "report_total"]);
    assert.notEqual(result.exitCode, 0);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    const unit = results.find((entry) => entry.unique_id.startsWith("unit_test."));
    assert.equal(unit?.status, "skipped");
    assert.match(unit?.message ?? "", /on-run-start hook failed/);
  });
});

test("cleans generated files while preserving resource paths", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await writeFile(projectFile, project + "\nmodel-paths: [models, scratch/kept]\nclean-targets: [scratch, target]\n");
    await mkdir(path.join(projectDirectory, "scratch", "kept"), { recursive: true });
    await mkdir(path.join(projectDirectory, "target"));
    await writeFile(path.join(projectDirectory, "scratch", "kept", "model.sql"), "select 1");
    await writeFile(path.join(projectDirectory, "scratch", "generated.txt"), "generated");
    await writeFile(path.join(projectDirectory, "target", "artifact.txt"), "generated");
    const cleaned = await invoke(["clean"]);
    assert.equal(cleaned.exitCode, 0, cleaned.exception?.message);
    assert.equal(await readFile(path.join(projectDirectory, "scratch", "kept", "model.sql"), "utf8"), "select 1");
    await assert.rejects(readFile(path.join(projectDirectory, "scratch", "generated.txt")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(projectDirectory, "target", "artifact.txt")), { code: "ENOENT" });

    const outside = path.join(path.dirname(projectDirectory), "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep.txt"), "keep");
    await writeFile(projectFile, project + "\nclean-targets: [../outside]\n");
    const rejected = await invoke(["clean"]);
    assert.equal(rejected.exception.code, "CLEAN_TARGET_OUTSIDE_PROJECT");
    assert.equal(await readFile(path.join(outside, "keep.txt"), "utf8"), "keep");
    await writeFile(projectFile, project + "\nclean-targets: [.]\n");
    assert.equal((await invoke(["clean"])).exitCode, 0);
    assert.equal(await readFile(path.join(projectDirectory, "models", "orders.sql"), "utf8"), "select 1 as id, 'open' as status union all select 1, 'paid'");
  });
});

test("removes installed project skills during clean and preserves local skills", async (t) => {
  const logs = [];
  t.mock.method(process.stdout, "write", (chunk) => {
    logs.push(String(chunk));
    return true;
  });
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const source = path.join(projectDirectory, "skills", "review");
    const installed = path.join(projectDirectory, ".claude", "skills", "review", "SKILL.md");
    const local = path.join(projectDirectory, ".claude", "skills", "local", "SKILL.md");
    await mkdir(source, { recursive: true });
    await mkdir(path.dirname(local), { recursive: true });
    await writeFile(path.join(source, "SKILL.md"), "---\nname: review\ndescription: Review SQL\n---\nReview queries.\n");
    await writeFile(local, "---\nname: local\ndescription: Local notes\n---\nKeep this.\n");
    const parsed = await invoke(["parse", "--ai-provider", "claude"]);
    assert.equal(parsed.exitCode, 0, parsed.exception?.message);
    assert.match(await readFile(installed, "utf8"), /dbt\.managed_by: dbt/);
    const cleaned = await invoke(["clean"]);
    assert.equal(cleaned.exitCode, 0, cleaned.exception?.message);
    await assert.rejects(readFile(installed), { code: "ENOENT" });
    assert.match(await readFile(local, "utf8"), /Keep this/);
    assert.ok(logs.some((line) => line.includes("Removed managed skill .claude/skills/review")));
  });
});

test("keeps configured symlinks and rejects clean targets through external directories", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    const outside = path.join(path.dirname(projectDirectory), "outside");
    const scratch = path.join(projectDirectory, "scratch");
    await mkdir(path.join(outside, "generated"), { recursive: true });
    await mkdir(scratch);
    await writeFile(path.join(outside, "generated", "keep.txt"), "keep");
    await symlink(outside, path.join(scratch, "linked"), "dir");
    await writeFile(path.join(scratch, "generated.txt"), "generated");
    await writeFile(projectFile, project + "\nmodel-paths: [models, scratch/linked]\nclean-targets: [scratch]\n");
    assert.equal((await invoke(["clean"])).exitCode, 0);
    assert.ok((await lstat(path.join(scratch, "linked"))).isSymbolicLink());
    await assert.rejects(readFile(path.join(scratch, "generated.txt")), { code: "ENOENT" });

    await writeFile(projectFile, project + "\nclean-targets: [scratch/linked/generated]\n");
    const rejected = await invoke(["clean"]);
    assert.equal(rejected.exception.code, "CLEAN_TARGET_OUTSIDE_PROJECT");
    assert.equal(await readFile(path.join(outside, "generated", "keep.txt"), "utf8"), "keep");

    await writeFile(projectFile, project + "\nclean-targets: [scratch/linked]\n");
    assert.equal((await invoke(["clean"])).exitCode, 0);
    await assert.rejects(lstat(path.join(scratch, "linked")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(outside, "generated", "keep.txt"), "utf8"), "keep");
  });
});

test("preserves configured resource directories when they are clean targets", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await writeFile(projectFile, project + "\nclean-targets: [models]\n");
    const result = await invoke(["clean"]);
    assert.equal(result.exitCode, 0, result.exception?.message);
    assert.match(await readFile(path.join(projectDirectory, "models", "orders.sql"), "utf8"), /select 1/);
  });
});

test("cleans missing and nested resource paths without removing their parents", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await mkdir(path.join(projectDirectory, "scratch", "nested"), { recursive: true });
    await writeFile(path.join(projectDirectory, "scratch", "nested", "generated.txt"), "generated");
    await writeFile(projectFile, project + "\nmodel-paths: [models, scratch/nested/future]\nclean-targets: [scratch, missing]\n");
    assert.equal((await invoke(["clean"])).exitCode, 0);
    await assert.rejects(lstat(path.join(projectDirectory, "scratch")), { code: "ENOENT" });
  });
});

test("preserves files when a clean target traverses a symbolic link loop", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await symlink("loop", path.join(projectDirectory, "loop"), "dir");
    await writeFile(projectFile, project + "\nclean-targets: [loop/generated]\n");
    const result = await invoke(["clean"]);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.exception.cause?.code, "ELOOP");
    assert.ok((await lstat(path.join(projectDirectory, "loop"))).isSymbolicLink());
    assert.match(await readFile(path.join(projectDirectory, "models", "orders.sql"), "utf8"), /select 1/);
  });
});

test("creates a pointer to the latest model version and validates aliases", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const createModel = DuckDbAdapter.prototype.createModel;
  const created = [];
  t.mock.method(DuckDbAdapter.prototype, "createModel", async function (options) {
    created.push({ identifier: options.relation.identifier, materialized: options.materialized, sql: options.sql });
    return createModel.call(this, options);
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    const properties = path.join(projectDirectory, "models", "versions.yml");
    await writeFile(path.join(projectDirectory, "models", "customer_v1.sql"), "select 1 as id");
    await writeFile(path.join(projectDirectory, "models", "customer_v2.sql"), "select 2 as id");
    const writeVersions = (pointer) =>
      writeFile(
        properties,
        [
          "version: 2",
          "models:",
          "  - name: customer",
          "    latest_version: 2",
          "    config:",
          "      latest_version_pointer:",
          ...pointer,
          "    versions:",
          "      - v: 1",
          "      - v: 2",
        ].join("\n"),
      );
    await writeVersions(["        enabled: true", "        alias: current_customer"]);
    const result = await invoke(["run", "--select", "customer"]);
    assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
    const pointer = created.find((entry) => entry.identifier === "current_customer");
    assert.equal(pointer?.materialized, "view");
    assert.match(pointer.sql, /customer_v2/);
    assert.equal(created.filter((entry) => entry.identifier === "current_customer").length, 1);

    created.length = 0;
    await writeVersions(["        enabled: false", "        alias: current_customer"]);
    assert.equal((await invoke(["run", "--select", "customer"])).exitCode, 0);
    assert.equal(
      created.some((entry) => entry.identifier === "current_customer"),
      false,
    );

    for (const pointer of [
      ["      latest_version_pointer: invalid"],
      ["      latest_version_pointer:", "        enabled: yes-please"],
      ["      latest_version_pointer:", "        enabled: true", "        alias: '  '"],
    ]) {
      await writeVersions([]);
      const contents = await readFile(properties, "utf8");
      await writeFile(properties, contents.replace("      latest_version_pointer:\n", "").replace("    versions:", pointer.join("\n") + "\n    versions:"));
      const invalid = await invoke(["run", "--select", "customer.v2"]);
      assert.notEqual(invalid.exitCode, 0, pointer.join("\n"));
      assert.match(JSON.stringify([invalid.exception?.message, invalid.result]), /latest_version_pointer/);
    }

    await writeVersions(["        enabled: true", "        alias: customer_v2"]);
    const collision = await invoke(["run", "--select", "customer.v2"]);
    assert.notEqual(collision.exitCode, 0);
    assert.ok(collision.result?.some((entry) => entry.message?.includes("already aliased")) || collision.exception?.message.includes("already aliased"));

    await writeVersions(["        enabled: true", "        alias: current_customer"]);
    const aliasMacro = path.join(projectDirectory, "macros", "pointer_alias.sql");
    await writeFile(aliasMacro, "{% macro generate_latest_version_pointer_alias(custom_alias_name, node) %} {% endmacro %}");
    const emptyAlias = await invoke(["run", "--select", "customer.v2"]);
    assert.notEqual(emptyAlias.exitCode, 0);
    assert.ok(
      emptyAlias.result?.some((entry) => entry.message?.includes("returned an empty name")) || emptyAlias.exception?.message.includes("returned an empty name"),
    );

    created.length = 0;
    await writeFile(
      aliasMacro,
      "{% macro generate_latest_version_pointer_alias(custom_alias_name, node) %}{{ custom_alias_name }}_{{ node.name }}{% endmacro %}",
    );
    const customAlias = await invoke(["run", "--select", "customer.v2"]);
    assert.equal(customAlias.exitCode, 0, customAlias.exception?.message ?? JSON.stringify(customAlias.result));
    assert.ok(created.some((entry) => entry.identifier === "current_customer_customer"));
  });
});

test("validates latest-version pointer settings during direct execution", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ projectDirectory, profilesDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "customer_v1.sql"), "select 1 as id");
    await writeFile(path.join(projectDirectory, "models", "customer_v2.sql"), "select 2 as id");
    await writeFile(
      path.join(projectDirectory, "models", "versions.yml"),
      "version: 2\nmodels:\n  - name: customer\n    latest_version: 2\n    versions: [{v: 1}, {v: 2}]\n",
    );
    const project = await loadProject(projectDirectory);
    const profile = await loadProfile(project, { profilesDirectory });
    for (const pointer of [null, "invalid", [], { enabled: "yes" }, { enabled: true, alias: " " }]) {
      const discovered = await discoverProject(project, { partialParse: false });
      const node = discovered.nodes.find((entry) => entry.uniqueId === "model.workflow.customer.v2");
      assert.ok(node);
      node.config.latestVersionPointer = pointer;
      if (node.unrenderedConfig) node.unrenderedConfig.latestVersionPointer = pointer;
      await assert.rejects(
        executeSelectedModels({
          args: parseArguments(["run", "--select", "customer.v2"]),
          project,
          profile,
          adapter: new DuckDbAdapter(),
          discovered,
          preparsed: true,
        }),
        { code: "INVALID_MODEL_VERSION", message: /latest_version_pointer/ },
      );
    }
  });
});

test("builds SQL functions before models that reference them", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const functions = path.join(projectDirectory, "functions");
    await mkdir(functions);
    await writeFile(path.join(functions, "double_value.sql"), "x * 2");
    await writeFile(
      path.join(functions, "functions.yml"),
      [
        "version: 2",
        "functions:",
        "  - name: double_value",
        "    arguments:",
        "      - name: x",
        "        data_type: INTEGER",
        "    returns:",
        "      data_type: INTEGER",
      ].join("\n"),
    );
    await writeFile(path.join(projectDirectory, "models", "report.sql"), "select {{ function('double_value') }}(3) as value");
    const built = await invoke(["build", "--select", "report"]);
    assert.equal(built.exitCode, 0, built.exception?.message);
    assert.ok(built.result.some((entry) => entry.unique_id === "function.workflow.double_value" && entry.status === "success"));
    const result = await invoke(["show", "--inline", "select * from report"]);
    assert.equal(result.exitCode, 0, result.exception?.message);
    assert.equal(tables[0][0].value, 6);
  });
});

test("records and retries individual function overloads", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  t.mock.method(PostgresAdapter.prototype, "connect", async () => {});
  t.mock.method(PostgresAdapter.prototype, "close", async () => {});
  t.mock.method(PostgresAdapter.prototype, "execute", async (sql) => {
    if (sql.includes("hook_failure")) throw new DbtError("post hook failed", { code: "HOOK_FAILED" });
    return { columns: [], rows: [], rowCount: 0 };
  });
  const calls = [];
  let fail = true;
  t.mock.method(PostgresAdapter.prototype, "createFunction", async ({ body, metadata }) => {
    calls.push(body);
    if (fail && metadata.returns.dataType === "VARCHAR") throw new Error("overload creation failed");
  });
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    await writeFile(
      path.join(profilesDirectory, "profiles.yml"),
      "workflow:\n  target: dev\n  outputs:\n    dev:\n      type: postgres\n      host: localhost\n      user: test\n      dbname: test\n      schema: public\n",
    );
    const functions = path.join(projectDirectory, "functions");
    await mkdir(functions);
    await writeFile(path.join(functions, "double_value.sql"), "x * 2");
    await writeFile(path.join(functions, "double_text.sql"), "concat(x, x)");
    await writeFile(
      path.join(functions, "functions.yml"),
      [
        "version: 2",
        "functions:",
        "  - name: double_value",
        "    arguments: [{name: x, data_type: INTEGER}]",
        "    returns: {data_type: INTEGER}",
        "    overloads:",
        "      - defined_in: double_text",
        "        arguments: [{name: x, data_type: VARCHAR}]",
        "        returns: {data_type: VARCHAR}",
      ].join("\n"),
    );
    const first = await invoke(["build", "--select", "double_value"]);
    const id = "function.workflow.double_value";
    assert.equal(first.exception?.code, "FUNCTION_BUILD_FAILED");
    const statuses = first.exception.functionOverloadStatuses;
    assert.deepEqual(statuses, [
      { defined_in: "double_value", status: "success" },
      { defined_in: "double_text", status: "error" },
    ]);
    assert.deepEqual(calls, ["x * 2", "concat(x, x)"]);
    assert.equal(await readFile(path.join(projectDirectory, "target", "compiled", "workflow", "functions", "double_text.sql"), "utf8"), "concat(x, x)\n");
    fail = false;
    const retried = await invoke(["build", "--select", "double_value"], {
      functionRetryStatuses: { [id]: statuses.map(({ defined_in, status }) => ({ definedIn: defined_in, status })) },
    });
    assert.equal(retried.exitCode, 0, retried.exception?.message ?? JSON.stringify(retried.result));
    assert.deepEqual(calls, ["x * 2", "concat(x, x)", "concat(x, x)"]);
    const propertiesPath = path.join(functions, "functions.yml");
    const properties = await readFile(propertiesPath, "utf8");
    await writeFile(propertiesPath, properties.replace("    overloads:", "    config: {post_hook: \"select 'hook_failure'\"}\n    overloads:"));
    const hookFailure = await invoke(["build", "--select", "double_value"]);
    assert.equal(hookFailure.exception?.code, "HOOK_FAILED");
    assert.deepEqual(hookFailure.exception.functionOverloadStatuses, [
      { defined_in: "double_value", status: "success" },
      { defined_in: "double_text", status: "success" },
    ]);
  });
});

test("runs and replaces bounded microbatch windows", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const file = path.join(projectDirectory, "models", "daily.sql");
    const config =
      "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-01', lookback=0) }}";
    const sql = "select 1 as id, timestamp '2025-01-01 12:00:00' as occurred_at union all select 2, timestamp '2025-01-02 12:00:00'";
    await writeFile(
      file,
      config +
        "\nselect * from (" +
        sql +
        ") as source_rows {% if model.batch %}where occurred_at >= timestamp '{{ model.batch.event_time_start.strftime(\"%Y-%m-%d %H:%M:%S\") }}' and occurred_at < timestamp '{{ model.batch.event_time_end.strftime(\"%Y-%m-%d %H:%M:%S\") }}'{% endif %}",
    );
    const args = ["run", "--select", "daily", "--event-time-start", "2025-01-01", "--event-time-end", "2025-01-03"];
    const first = await invoke(args);
    assert.equal(first.exitCode, 0, first.exception?.message);
    const second = await invoke(args);
    assert.equal(second.exitCode, 0, second.exception?.message);
    const shown = await invoke(["show", "--inline", "select count(*) as total, count(distinct id) as distinct_ids from daily"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.deepEqual(tables[0][0], { total: 2, distinct_ids: 2 });
  });
});

test("passes rendered headers and contracts to table and microbatch materializations", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const models = path.join(projectDirectory, "models");
    await writeFile(path.join(models, "contracted.sql"), "{{ config(materialized='table', sql_header='-- {{ var(\"label\") }}') }} select 1 as id");
    await writeFile(
      path.join(models, "daily_contract.sql"),
      "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-01', lookback=0, on_schema_change='fail', sql_header='-- {{ var(\"label\") }}') }} " +
        "select 1 as id, timestamp '2025-01-01 12:00:00' as occurred_at",
    );
    await writeFile(
      path.join(models, "contracts.yml"),
      [
        "version: 2",
        "models:",
        "  - name: contracted",
        "    config: {contract: {enforced: true}}",
        "    columns: [{name: id, data_type: integer}]",
        "  - name: daily_contract",
        "    config: {contract: {enforced: true}}",
        "    columns: [{name: id, data_type: integer}, {name: occurred_at, data_type: timestamp}]",
      ].join("\n"),
    );
    const calls = [];
    const createModel = DuckDbAdapter.prototype.createModel;
    t.mock.method(DuckDbAdapter.prototype, "createModel", async function (options) {
      calls.push(options);
      return createModel.call(this, options);
    });
    const result = await invoke([
      "run",
      "--select",
      "contracted daily_contract",
      "--vars",
      "{label: reporting}",
      "--event-time-start",
      "2025-01-01",
      "--event-time-end",
      "2025-01-02",
    ]);
    assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.sqlHeader, "-- reporting");
      assert.equal(call.contractEnforced, true);
      assert.equal(call.contract.columns[0].name, "id");
    }
    const batch = calls.find((call) => call.microbatch);
    assert.equal(batch.onSchemaChange, "fail");
    assert.deepEqual(
      batch.contract.columns.map((column) => column.name),
      ["id", "occurred_at"],
    );
  });
});

test("retries only failed microbatch windows", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const file = path.join(projectDirectory, "models", "daily.sql");
    const config =
      "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-01', lookback=0) }}";
    const sql = "select 1 as id, date '2025-01-01' as occurred_at union all select 2, date '2025-01-02'";
    const filter =
      "{% if model.batch %}where occurred_at >= date '{{ model.batch.event_time_start.strftime('%Y-%m-%d') }}' and occurred_at < date '{{ model.batch.event_time_end.strftime('%Y-%m-%d') }}'{% endif %}";
    const valid = config + "\nselect * from (" + sql + ") as source_rows " + filter;
    await writeFile(
      file,
      config +
        "\n{% if model.batch and model.batch.id == '20250102' %}select missing from absent_table{% else %}select * from (" +
        sql +
        ") as source_rows " +
        filter +
        "{% endif %}",
    );
    const failed = await invoke(["run", "--select", "daily", "--event-time-start", "2025-01-01", "--event-time-end", "2025-01-03"]);
    assert.equal(failed.success, false);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.equal(results.find((entry) => entry.unique_id === "model.workflow.daily").adapter_response.microbatch_failed_batches[0].id, "20250102");
    await writeFile(file, valid);
    const retry = await invoke(["retry"]);
    assert.equal(retry.exitCode, 0, retry.exception?.message);
    const shown = await invoke(["show", "--inline", "select count(*) as total from daily"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.equal(tables[0][0].total, 2);
  });
});

test("reuses a relative sample window on retry and accepts an explicit replacement", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-01-03T00:00:00Z") });
  await fixture(async ({ invoke, projectDirectory }) => {
    const model = path.join(projectDirectory, "models", "sampled_daily.sql");
    const config =
      "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-01', lookback=0) }}";
    const valid = config + "\nselect 1 as id, date '2025-01-02' as occurred_at";
    await writeFile(
      model,
      config + "\n{% if model.batch.id == '20250102' %}select missing from absent_table{% else %}select 1 as id, date '2025-01-01' as occurred_at{% endif %}",
    );
    const failed = await invoke(["run", "--select", "sampled_daily", "--sample", "2 days"]);
    assert.equal(failed.success, false);
    const artifact = path.join(projectDirectory, "target", "run_results.json");
    const readResults = async () => JSON.parse(await readFile(artifact, "utf8"));
    const originalWindow = { start: "2025-01-01 00:00:00+00:00", end: "2025-01-03 00:00:00+00:00" };
    assert.deepEqual((await readResults()).args.sample_window, originalWindow);

    t.mock.timers.setTime(new Date("2025-01-06T00:00:00Z").getTime());
    const retry = await invoke(["retry"]);
    assert.equal(retry.success, false);
    assert.deepEqual((await readResults()).args.sample_window, originalWindow);

    await writeFile(model, valid);
    const replaced = await invoke(["retry", "--sample", "{start: '2025-01-02', end: '2025-01-03'}"]);
    assert.equal(replaced.exitCode, 0, replaced.exception?.message);
    assert.deepEqual((await readResults()).args.sample_window, { start: "2025-01-02 00:00:00+00:00", end: "2025-01-03 00:00:00+00:00" });
  });
});

test("retries a failed operation with its saved macro arguments", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const macro = path.join(projectDirectory, "macros", "cleanup.sql");
    await writeFile(macro, "{% macro clean_status(value) %}select missing from absent_table{% endmacro %}");
    const failed = await invoke(["run-operation", "clean_status", "--args", "{value: paid}"]);
    assert.equal(failed.success, false);
    const selected = await invoke(["retry", "--select", "orders"]);
    assert.equal(selected.exception?.code, "CLI_USAGE");
    await writeFile(macro, "{% macro clean_status(value) %}create table operation_result as select '{{ value }}' as status{% endmacro %}");
    const retry = await invoke(["retry"]);
    assert.equal(retry.exitCode, 0, retry.exception?.message);
    const artifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8"));
    assert.equal(artifact.args.retry_command, "run-operation");
    assert.deepEqual(artifact.args.macro_args, { value: "paid" });
    assert.match(artifact.results[0].compiled_code, /paid/);
    const query = await invoke(["show", "--inline", "select status from operation_result"]);
    assert.equal(query.exitCode, 0, query.exception?.message);
  });
});

test("limits retries to failed resources matching selection and exclusion", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const models = path.join(projectDirectory, "models");
    for (const name of ["broken_one", "broken_two"]) await writeFile(path.join(models, `${name}.sql`), "select missing from absent_table");
    const failed = await invoke(["run", "--select", "broken_one", "--select", "broken_two"]);
    assert.equal(failed.success, false);
    const artifact = path.join(projectDirectory, "target", "run_results.json");
    const original = await readFile(artifact, "utf8");
    for (const name of ["broken_one", "broken_two"]) await writeFile(path.join(models, `${name}.sql`), "select 1 as id");
    for (const [options, expected] of [
      [["--select", "broken_one"], ["model.workflow.broken_one"]],
      [["--exclude", "broken_one"], ["model.workflow.broken_two"]],
      [["--select", "orders"], []],
    ]) {
      await writeFile(artifact, original);
      const retry = await invoke(["retry", ...options]);
      assert.equal(retry.exitCode, 0, retry.exception?.message);
      const results = JSON.parse(await readFile(artifact, "utf8")).results;
      assert.deepEqual(results.map((entry) => entry.unique_id).sort(), expected);
    }
  });
});

test("runs project checks with selection filters and severity", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const checks = path.join(projectDirectory, "checks");
    await mkdir(checks);
    await writeFile(
      path.join(checks, "properties.yml"),
      [
        "version: 2",
        "checks:",
        "  - name: passing",
        "  - name: warning",
        "    config: {severity: warn}",
        "  - name: failing",
        "  - name: disabled",
        "    config: {enabled: false}",
      ].join("\n"),
    );
    await writeFile(path.join(checks, "passing.sql"), "select 'model.workflow.report' as unique_id");
    await writeFile(path.join(checks, "warning.sql"), "select 'model.workflow.orders' as unique_id");
    await writeFile(path.join(checks, "failing.sql"), "select 'model.workflow.orders' as unique_id");
    await writeFile(path.join(checks, "disabled.sql"), "select 1");
    const filtered = await invoke(["check", "--select", "orders", "--limit", "0"]);
    assert.equal(filtered.success, false);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.equal(results.find((entry) => entry.unique_id === "check.workflow.passing").status, "pass");
    assert.equal(results.find((entry) => entry.unique_id === "check.workflow.warning").status, "warn");
    assert.equal(results.find((entry) => entry.unique_id === "check.workflow.failing").status, "fail");
    const disabled = await invoke(["check", "disabled"]);
    assert.equal(disabled.exitCode, 0, disabled.exception?.message);
    const missing = await invoke(["check", "missing"]);
    assert.equal(missing.exception.code, "CHECK_NOT_FOUND");
  });
});

test("records non-error check failures and continues with later checks", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const execute = DuckDbAdapter.prototype.execute;
  t.mock.method(DuckDbAdapter.prototype, "execute", function (sql, ...args) {
    if (sql.trim() === "select 'check_adapter_failure' as id") throw "adapter unavailable";
    return execute.call(this, sql, ...args);
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    const checks = path.join(projectDirectory, "checks");
    await mkdir(checks);
    await writeFile(path.join(checks, "a_failure.sql"), "select 'check_adapter_failure' as id");
    await writeFile(path.join(checks, "b_pass.sql"), "select 1 as id where false");
    const result = await invoke(["check"]);
    assert.equal(result.exitCode, 1, result.exception?.message);
    const entries = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    const failure = entries.find((entry) => entry.unique_id === "check.workflow.a_failure");
    assert.equal(failure.status, "error");
    assert.equal(failure.message, "adapter unavailable");
    assert.equal(entries.find((entry) => entry.unique_id === "check.workflow.b_pass").status, "pass");
  });
});

test("records string failures returned by warehouse adapters", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const errors = [];
  t.mock.method(process.stderr, "write", (message) => {
    errors.push(String(message));
    return true;
  });
  t.mock.method(DuckDbAdapter.prototype, "createModel", async () => {
    throw "model driver failed";
  });
  t.mock.method(DuckDbAdapter.prototype, "loadSeed", async () => {
    throw "seed driver failed";
  });
  const execute = DuckDbAdapter.prototype.execute;
  t.mock.method(DuckDbAdapter.prototype, "execute", function (sql, ...args) {
    if (sql.includes("driver_failure")) throw "query driver failed";
    return execute.call(this, sql, ...args);
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    await mkdir(path.join(projectDirectory, "seeds"));
    await writeFile(path.join(projectDirectory, "seeds", "countries.csv"), "id\n1\n");
    await mkdir(path.join(projectDirectory, "tests"));
    await writeFile(path.join(projectDirectory, "tests", "broken.sql"), "select 'driver_failure' as id");
    const resultsPath = path.join(projectDirectory, "target", "run_results.json");
    for (const [args, id, message] of [
      [["run", "--select", "orders"], "model.workflow.orders", "model driver failed"],
      [["seed"], "seed.workflow.countries", "seed driver failed"],
      [["test", "--select", "broken"], "test.workflow.broken", "query driver failed"],
      [["show", "--inline", "select 'driver_failure' as id"], "model.workflow.__inline__", "query driver failed"],
      [["run-operation", "--sql", "select 'driver_failure' as id"], "operation.workflow.inline_query", "query driver failed"],
    ]) {
      const result = await invoke(args);
      assert.equal(result.success, false, args.join(" "));
      const entry = JSON.parse(await readFile(resultsPath, "utf8")).results.find((record) => record.unique_id === id);
      assert.equal(entry?.status, "error", args.join(" "));
      assert.match(entry.message, new RegExp(message));
    }
    await writeFile(
      path.join(projectDirectory, "models", "daily.sql"),
      "{{ config(materialized='incremental', incremental_strategy='microbatch', event_time='occurred_at', batch_size='day', begin='2025-01-01') }}\n" +
        "select 1 as id, date '2025-01-01' as occurred_at",
    );
    const batch = await invoke(["run", "--select", "daily", "--event-time-start", "2025-01-01", "--event-time-end", "2025-01-02"]);
    assert.equal(batch.success, false);
    const entry = JSON.parse(await readFile(resultsPath, "utf8")).results.find((record) => record.unique_id === "model.workflow.daily");
    assert.equal(entry.status, "error");
    assert.equal(entry.adapter_response.microbatch_failed_batches[0].id, "20250101");
    assert.match(entry.message, /microbatch.*require retry/);
    assert.ok(errors.some((message) => message.includes("batch 20250101: model driver failed")));
  });
});

test("runs checks before building and honors the skip option", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const checks = path.join(projectDirectory, "checks");
    await mkdir(checks);
    await writeFile(path.join(projectDirectory, "models", "report.sql"), "select 1 as total");
    await writeFile(path.join(checks, "quality.sql"), "select 'model.workflow.report' as unique_id");
    const failed = await invoke(["build", "--select", "report"]);
    assert.equal(failed.exitCode, 1, failed.exception?.message);
    const readResults = async () => JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    const blocked = await readResults();
    assert.equal(blocked.find((entry) => entry.unique_id === "check.workflow.quality").status, "fail");
    assert.equal(
      blocked.some((entry) => entry.unique_id === "model.workflow.report"),
      false,
    );

    const skipped = await invoke(["build", "--select", "report", "--skip-checks"]);
    assert.equal(skipped.exitCode, 0, skipped.exception?.message);
    assert.equal(
      (await readResults()).some((entry) => entry.unique_id === "check.workflow.quality"),
      false,
    );

    await writeFile(path.join(checks, "quality.sql"), "select 'model.workflow.report' as unique_id where false");
    const passed = await invoke(["build", "--select", "report"]);
    assert.equal(passed.exitCode, 0, passed.exception?.message);
    const completed = await readResults();
    assert.equal(completed.find((entry) => entry.unique_id === "check.workflow.quality").status, "pass");
    assert.equal(completed.find((entry) => entry.unique_id === "model.workflow.report").status, "success");
  });
});

test("exposes check results to end hooks with their resource identity", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const run = await invoke(["run", "--select", "orders"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    const checks = path.join(projectDirectory, "checks");
    await mkdir(checks);
    await writeFile(path.join(checks, "quality.sql"), "select 'model.workflow.report' as unique_id where false");
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await writeFile(
      projectFile,
      project +
        "\non-run-end:\n  - \"create table hook_summary as select '{{ results[0].node.resource_type }}' as kind, '{{ results[0].node.name }}' as name\"\n",
    );
    const build = await invoke(["build", "--select", "report"]);
    assert.equal(build.exitCode, 0, build.exception?.message);
    const shown = await invoke(["show", "--inline", "select * from hook_summary"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.deepEqual(tables[0], [{ kind: "check", name: "quality" }]);
  });
});

test("filters check rows by configured columns and reports invalid results", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const checks = path.join(projectDirectory, "checks");
    await mkdir(checks);
    const definitions = [
      ["filtered", { selection_filter_on: ["left_id", "right_id"], severity: "warn" }],
      ["unfiltered", { selection_filter_on: "none", severity: "warn" }],
      ["missing_column", { selection_filter_on: "missing" }],
      ["empty_query", {}],
      ["broken_query", {}],
    ];
    const yaml = ["version: 2", "checks:", ...definitions.map(([name, config]) => `  - name: ${name}\n    config: ${JSON.stringify(config)}`)].join("\n");
    await writeFile(path.join(checks, "properties.yml"), yaml);
    const query = "select 'model.workflow.orders' as left_id, null as right_id union all select null, 'model.workflow.report'";
    for (const name of ["filtered", "unfiltered", "missing_column"]) await writeFile(path.join(checks, name + ".sql"), query);
    await writeFile(path.join(checks, "empty_query.sql"), "{{ '' }}");
    await writeFile(path.join(checks, "broken_query.sql"), "select * from missing_table");
    const result = await invoke(["check", "--select", "orders", "--limit", "0"]);
    assert.equal(result.exitCode, 1, result.exception?.message);
    const entries = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    const find = (name) => entries.find((entry) => entry.unique_id === "check.workflow." + name);
    assert.equal(find("filtered").status, "warn");
    assert.equal(find("filtered").adapter_response.rows_returned, 1);
    assert.equal(find("filtered").adapter_response.rows_displayed, 0);
    assert.equal(find("unfiltered").adapter_response.rows_returned, 2);
    for (const name of ["missing_column", "empty_query", "broken_query"]) assert.equal(find(name).status, "error", name);
    const limit = await invoke(["check", "filtered", "--limit", "-2"]);
    assert.equal(limit.exception.code, "CLI_USAGE");
    await writeFile(path.join(checks, "properties.yml"), yaml.replace('"selection_filter_on":["left_id","right_id"]', '"selection_filter_on":[""]'));
    const invalid = await invoke(["check"]);
    assert.equal(invalid.exception.code, "INVALID_CHECK_CONFIG");
  });
});

test("validates check filters when executing a discovered project", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const errors = [];
  t.mock.method(process.stderr, "write", (chunk) => {
    errors.push(String(chunk));
    return true;
  });
  await fixture(async ({ projectDirectory }) => {
    const checks = path.join(projectDirectory, "checks");
    await mkdir(checks);
    await writeFile(path.join(checks, "quality.sql"), "select 'model.workflow.orders' as unique_id");
    const project = await loadProject(projectDirectory);
    const discovered = await discoverProject(project, { partialParse: false });
    const check = discovered.checks.find((entry) => entry.name === "quality");
    assert.ok(check);
    for (const selection_filter_on of [[], [""], ["unique_id", 1], 42]) {
      check.config.selection_filter_on = selection_filter_on;
      const entries = [];
      const summary = await executeProjectChecks({
        project,
        discovered,
        selectedResourceIds: new Set(["model.workflow.orders"]),
        runResults: { add: (entry) => entries.push(entry) },
      });
      assert.equal(summary.failed, 1);
      assert.match(entries[0].message, /selection_filter_on must be/);
      assert.match(errors.at(-1), /selection_filter_on must be/);
    }
  });
});

test("prints complete check rows and keeps checks without selection columns", async (t) => {
  const output = [];
  t.mock.method(process.stdout, "write", (chunk) => {
    output.push(String(chunk).trim());
    return true;
  });
  for (const method of ["warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const checks = path.join(projectDirectory, "checks");
    await mkdir(checks);
    await writeFile(
      path.join(checks, "properties.yml"),
      "version: 2\nchecks:\n  - name: totals\n    config: {severity: warn}\n  - name: scoped\n    config: {selection_filter_on: RESOURCE_ID}\n",
    );
    await writeFile(path.join(checks, "totals.sql"), "select 1234567890123456789::bigint as total, null::varchar as note");
    await writeFile(
      path.join(checks, "scoped.sql"),
      "select 'model.workflow.orders' as resource_id union all select null union all select 'model.workflow.report'",
    );
    const result = await invoke(["check", "--select", "orders", "--limit", "-1"]);
    assert.equal(result.exitCode, 1, result.exception?.message);
    const rows = output.filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
    assert.ok(
      rows.some((row) => String(row.total) === "1234567890123456789" && row.note === null),
      JSON.stringify(rows),
    );
    assert.deepEqual(
      rows.filter((row) => row.resource_id).map((row) => row.resource_id),
      ["model.workflow.orders"],
    );
    const entries = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.equal(entries.find((entry) => entry.unique_id === "check.workflow.totals").adapter_response.rows_displayed, 1);
    assert.equal(entries.find((entry) => entry.unique_id === "check.workflow.scoped").adapter_response.rows_returned, 1);
  });
});

test("generates and reuses documentation and lists selected resource fields", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const missing = await invoke(["docs", "generate", "--no-compile"]);
    assert.equal(missing.success, false);
    const generated = await invoke(["docs", "generate", "--output-dir", "docs-output"]);
    assert.equal(generated.exitCode, 0, generated.exception?.message);
    const index = await readFile(path.join(projectDirectory, "docs-output", "index.html"), "utf8");
    assert.match(index, /workflow documentation/);
    const catalog = JSON.parse(await readFile(path.join(projectDirectory, "docs-output", "catalog.json"), "utf8"));
    assert.ok(catalog.nodes);
    const staticDocs = await invoke(["docs", "generate", "--no-write-index", "--output-dir", "static-docs"], { sendAnonymousUsageStats: false });
    assert.equal(staticDocs.exitCode, 0, staticDocs.exception?.message);
    const staticIndex = await readFile(path.join(projectDirectory, "static-docs", "index.html"), "utf8");
    assert.match(staticIndex, /<article id="model\.workflow\.orders"/);
    assert.doesNotMatch(staticIndex, /assets\/app\.js/);
    const reused = await invoke(["docs", "generate", "--no-compile"]);
    assert.equal(reused.exitCode, 0, reused.exception?.message);
    const listed = await invoke(["list", "--select", "orders", "--output", "json", "--output-keys", "name,config.materialized"]);
    assert.equal(listed.exitCode, 0, listed.exception?.message);
    const invalid = await invoke(["docs", "generate", "--select", "orders"]);
    assert.equal(invalid.success, false);
  });
});

test("lists resource paths and resolves public parents through ephemeral models", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "{{ config(access='public', materialized='table') }} select 1 as id");
    await writeFile(path.join(projectDirectory, "models", "customers.sql"), "{{ config(access='public') }} select 1 as id");
    await writeFile(path.join(projectDirectory, "models", "bridge.sql"), "{{ config(materialized='ephemeral') }} select * from {{ ref('orders') }}");
    await writeFile(
      path.join(projectDirectory, "models", "other_bridge.sql"),
      "{{ config(materialized='ephemeral') }} select * from {{ ref('customers') }} join {{ ref('orders') }} using (id)",
    );
    await writeFile(path.join(projectDirectory, "models", "report.sql"), "select * from {{ ref('bridge') }} join {{ ref('other_bridge') }} using (id)");
    const output = [];
    const write = t.mock.method(process.stdout, "write", (chunk) => {
      output.push(String(chunk));
      return true;
    });
    try {
      for (const [format, expected] of [
        ["name", "workflow.report"],
        ["path", "models/report.sql"],
        ["selector", "model.workflow.report"],
      ]) {
        output.length = 0;
        const result = await invoke(["list", "--select", "report", "--output", format]);
        assert.equal(result.exitCode, 0, result.exception?.message);
        assert.equal(output.join("").trim(), expected);
      }
      output.length = 0;
      const result = await invoke(["list", "--select", "report", "--output", "json", "--output-keys", "name direct_parents config.materialized missing"]);
      assert.equal(result.exitCode, 0, result.exception?.message);
      assert.deepEqual(JSON.parse(output.join("").trim()), {
        name: "report",
        direct_parents: ["model.workflow.customers", "model.workflow.orders"],
        config: { materialized: "view" },
      });
    } finally {
      write.mock.restore();
    }
  });
});

test("loads seeds and evaluates source freshness through both command forms", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const seeds = path.join(projectDirectory, "seeds");
    await mkdir(seeds);
    await writeFile(path.join(seeds, "events.csv"), "id,loaded_at\n1,2020-01-01 00:00:00\n2,2020-01-02 00:00:00\n");
    const seed = await invoke(["seed"]);
    assert.equal(seed.exitCode, 0, seed.exception?.message);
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
    const freshness = await invoke(["source", "freshness", "--select", "source:raw.events"]);
    assert.equal(freshness.exitCode, 1, freshness.exception?.message);
    const artifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "sources.json"), "utf8"));
    assert.equal(artifact.results[0].status, "error");
    const modern = await invoke(["freshness", "--select", "source:raw.events"]);
    assert.equal(modern.exitCode, 1, modern.exception?.message);
    const output = [];
    const write = t.mock.method(process.stdout, "write", (chunk) => {
      output.push(String(chunk));
      return true;
    });
    try {
      const listed = await invoke(["list", "--select", "source:raw.events", "--output", "selector"]);
      assert.equal(listed.exitCode, 0, listed.exception?.message);
      assert.equal(output.join("").trim(), "source.workflow.models.raw.events");
    } finally {
      write.mock.restore();
    }
  });
});

test("skips remaining seeds after a failure only when fail fast is enabled", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stderr, "write", () => true);
  t.mock.method(process.stdout, "write", () => true);
  await fixture(async ({ invoke, projectDirectory }) => {
    const seeds = path.join(projectDirectory, "seeds");
    await mkdir(seeds);
    await writeFile(path.join(seeds, "a_invalid.csv"), 'id,name\n1,"unterminated');
    await writeFile(path.join(seeds, "z_valid.csv"), "id,name\n1,valid\n");
    for (const failFast of [true, false]) {
      const result = await invoke(["seed", ...(failFast ? ["--fail-fast"] : [])]);
      assert.equal(result.exitCode, 1);
      const artifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8"));
      assert.equal(artifact.results.find((entry) => entry.unique_id === "seed.workflow.a_invalid").status, "error");
      assert.equal(artifact.results.find((entry) => entry.unique_id === "seed.workflow.z_valid").status, failFast ? "skipped" : "success");
    }
  });
});

test("locks and installs local packages through deps", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const packageRoot = path.join(projectDirectory, "local_package");
    await mkdir(path.join(packageRoot, "models"), { recursive: true });
    await writeFile(path.join(packageRoot, "dbt_project.yml"), "name: local_package\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(packageRoot, "models", "example.sql"), "select 1 as id");
    await writeFile(path.join(projectDirectory, "packages.yml"), "packages:\n  - local: local_package\n");
    const locked = await invoke(["deps", "--lock"]);
    assert.equal(locked.exitCode, 0, locked.exception?.message);
    assert.match(await readFile(path.join(projectDirectory, "package-lock.yml"), "utf8"), /name: local_package/);
    await assert.rejects(readFile(path.join(projectDirectory, "dbt_packages", "local_package", "dbt_project.yml")), { code: "ENOENT" });
    const installed = await invoke(["deps"]);
    assert.equal(installed.exitCode, 0, installed.exception?.message);
    assert.match(await readFile(path.join(projectDirectory, "dbt_packages", "local_package", "dbt_project.yml"), "utf8"), /name: local_package/);
    const compiled = await invoke(["compile", "--select", "local_package.example"]);
    assert.equal(compiled.exitCode, 0, compiled.exception?.message);
  });
});

test("exports saved queries to tables and views during builds", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  const previous = process.env.DBT_ENGINE_EXPORT_SAVED_QUERIES;
  process.env.DBT_ENGINE_EXPORT_SAVED_QUERIES = "true";
  try {
    await fixture(async ({ invoke, projectDirectory }) => {
      await writeFile(
        path.join(projectDirectory, "models", "semantic.yml"),
        [
          "version: 2",
          "semantic_models:",
          "  - name: orders",
          "    model: ref('orders')",
          "    entities:",
          "      - {name: order, type: primary, expr: id}",
          "    dimensions:",
          "      - {name: status, type: categorical, expr: status}",
          "    measures:",
          "      - {name: order_count, agg: count, expr: id}",
          "metrics:",
          "  - name: order_count",
          "    type: simple",
          "    type_params:",
          "      measure: order_count",
          "      metric_aggregation_params: {agg: count, semantic_model: orders, expr: id}",
          "saved_queries:",
          "  - name: orders_by_status",
          "    query_params: {metrics: [order_count], group_by: [order__status]}",
          "    exports:",
          "      - name: status_view",
          "      - name: status_table",
          "        config: {export_as: table, alias: status_counts}",
        ].join("\n"),
      );
      const run = await invoke(["run", "--select", "orders"]);
      assert.equal(run.exitCode, 0, run.exception?.message);
      const projectFile = path.join(projectDirectory, "dbt_project.yml");
      const project = await readFile(projectFile, "utf8");
      const hook =
        "create or replace table saved_query_result as select '{{ results[0].node.resource_type }}' as kind, " +
        "'{{ results[0].node.package_name }}' as package_name, '{{ results[0].node.name }}' as name";
      await writeFile(projectFile, `${project}\non-run-end:\n  - ${JSON.stringify(hook)}\n`);
      const build = await invoke(["build", "--select", "orders_by_status"]);
      assert.equal(build.exitCode, 0, build.exception?.message);
      assert.ok(build.result.some((entry) => entry.unique_id === "saved_query.workflow.orders_by_status" && entry.status === "success"));
      for (const relation of ["status_view", "status_counts"]) {
        const shown = await invoke(["show", "--inline", `select * from ${relation} order by all`]);
        assert.equal(shown.exitCode, 0, shown.exception?.message);
      }
      assert.deepEqual(tables[0], tables[1]);
      assert.equal(tables[0].length, 2);
      const hookResult = await invoke(["show", "--inline", "select * from saved_query_result"]);
      assert.equal(hookResult.exitCode, 0, hookResult.exception?.message);
      assert.deepEqual(tables[2], [{ kind: "saved_query", package_name: "workflow", name: "orders_by_status" }]);
      const downstream = await invoke(["build", "--select", "orders", "--exclude", "resource_type:test"]);
      assert.equal(downstream.exitCode, 0, downstream.exception?.message);
      assert.ok(downstream.result.some((entry) => entry.unique_id === "saved_query.workflow.orders_by_status" && entry.status === "success"));

      const createModel = DuckDbAdapter.prototype.createModel;
      t.mock.method(DuckDbAdapter.prototype, "createModel", async function (options) {
        if (options.relation.identifier === "orders") throw new Error("Orders build failed");
        return createModel.call(this, options);
      });
      const failed = await invoke(["build", "--select", "orders", "--exclude", "resource_type:test"]);
      assert.notEqual(failed.exitCode, 0);
      const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
      assert.ok(results.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "error"));
      assert.ok(results.some((entry) => entry.unique_id === "saved_query.workflow.orders_by_status" && entry.status === "skipped"));

      await writeFile(path.join(projectDirectory, "models", "orders.sql"), "{{ config(on_error='continue') }} select 1 as id, 'open' as status");
      const continued = await invoke(["build", "--select", "orders", "--exclude", "resource_type:test"]);
      assert.notEqual(continued.exitCode, 0);
      const continuedResults = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
      assert.ok(continuedResults.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "error"));
      assert.ok(continuedResults.some((entry) => entry.unique_id === "saved_query.workflow.orders_by_status" && entry.status === "success"));

      const stopped = await invoke(["build", "--select", "orders", "--exclude", "resource_type:test", "--fail-fast"]);
      assert.notEqual(stopped.exitCode, 0);
      const stoppedResults = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
      assert.ok(stoppedResults.some((entry) => entry.unique_id === "saved_query.workflow.orders_by_status" && entry.status === "skipped"));
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_EXPORT_SAVED_QUERIES;
    else process.env.DBT_ENGINE_EXPORT_SAVED_QUERIES = previous;
  }
});

test("records freshness warnings, errors, future timestamps, and query failures", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "fresh_model.sql"), "select current_timestamp as loaded_at");
    await writeFile(
      path.join(projectDirectory, "models", "fresh_model.yml"),
      [
        "version: 2",
        "models:",
        "  - name: fresh_model",
        "    config:",
        "      materialized: table",
        "      loaded_at_field: loaded_at",
        "      freshness: {warn_after: {count: 1, period: hour}}",
      ].join("\n"),
    );
    await writeFile(
      path.join(projectDirectory, "models", "freshness.yml"),
      [
        "version: 2",
        "sources:",
        "  - name: raw",
        "    schema: main",
        "    tables:",
        "      - name: future",
        "        loaded_at_query: select current_timestamp + interval '1 day'",
        "        freshness: {warn_after: {count: 1, period: hour}, error_after: {count: 2, period: hour}}",
        "      - name: warning",
        "        loaded_at_query: select current_timestamp - interval '90 minutes'",
        "        freshness: {warn_after: {count: 1, period: hour}, error_after: {count: 2, period: hour}}",
        "      - name: stale",
        "        loaded_at_query: select current_timestamp - interval '3 hours'",
        "        freshness: {warn_after: {count: 1, period: hour}, error_after: {count: 2, period: hour}}",
        "      - name: empty",
        "        loaded_at_query: select cast(null as timestamp)",
        "        freshness: {warn_after: {count: 1, period: hour}}",
        "      - name: broken",
        "        loaded_at_field: loaded_at",
        "        freshness: {warn_after: {count: 1, period: hour}}",
      ].join("\n"),
    );
    const run = await invoke(["run", "--select", "fresh_model"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    const result = await invoke(["freshness"]);
    assert.equal(result.exitCode, 1, result.exception?.message);
    const artifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "freshness.json"), "utf8"));
    const statuses = Object.fromEntries(artifact.results.map((row) => [row.unique_id, row.status]));
    assert.equal(statuses["model.workflow.fresh_model"], "Pass");
    assert.equal(statuses["source.workflow.raw.future"], "Pass");
    assert.equal(statuses["source.workflow.raw.warning"], "Warn");
    assert.equal(statuses["source.workflow.raw.stale"], "Error");
    assert.equal(statuses["source.workflow.raw.empty"], "Error");
    assert.equal(statuses["source.workflow.raw.broken"], "Error");
    const sources = JSON.parse(await readFile(path.join(projectDirectory, "target", "sources.json"), "utf8"));
    assert.ok(sources.results.some((row) => row.status === "runtime error" && row.error));
  });
});

test("batches compatible tests before scheduling downstream models", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(
      path.join(projectDirectory, "models", "schema.yml"),
      [
        "version: 2",
        "models:",
        "  - name: orders",
        "    columns:",
        "      - name: id",
        "        data_tests: [unique, not_null]",
        "      - name: status",
        "        data_tests: [unique, not_null]",
      ].join("\n"),
    );
    const failed = await invoke(["build", "--select", "+report", "--batch-tests", "--use-fast-test-edges"]);
    assert.equal(failed.exitCode, 1, failed.exception?.message);
    const resultsPath = path.join(projectDirectory, "target", "run_results.json");
    const results = JSON.parse(await readFile(resultsPath, "utf8")).results;
    assert.equal(results.filter((entry) => entry.status === "fail").length, 1);
    assert.equal(results.filter((entry) => entry.status === "pass").length, 3);
    assert.equal(results.filter((entry) => entry.adapter_response?.batch_test_count === 2).length, 4);
    assert.ok(results.some((entry) => entry.unique_id === "model.workflow.report" && entry.status === "skipped"));
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id, 'open' as status union all select 2, 'paid'");
    const success = await invoke(["build", "--select", "+report", "--batch-tests", "--no-use-fast-test-edges"]);
    assert.equal(success.exitCode, 0, success.exception?.message);
    const retried = JSON.parse(await readFile(resultsPath, "utf8")).results;
    assert.equal(retried.filter((entry) => entry.status === "pass").length, 4);
    assert.ok(retried.some((entry) => entry.unique_id === "model.workflow.report" && entry.status === "success"));
  });
});

test("marks unscheduled data tests as skipped when execution is interrupted", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id, 'open' as status union all select 2, 'paid'");
    await writeFile(
      path.join(projectDirectory, "models", "schema.yml"),
      [
        "version: 2",
        "models:",
        "  - name: orders",
        "    columns:",
        "      - name: id",
        "        data_tests: [unique, not_null]",
        "      - name: status",
        "        data_tests: [unique, not_null]",
      ].join("\n"),
    );
    const built = await invoke(["run", "--select", "orders"]);
    assert.equal(built.exitCode, 0, built.exception?.message);
    const project = await loadProject(projectDirectory);
    const profile = await loadProfile(project, { profilesDirectory });
    for (const batchTests of [false, true]) {
      const discovered = await discoverProject(project, { partialParse: false });
      const adapter = new DuckDbAdapter();
      const execute = adapter.execute.bind(adapter);
      let interrupted = false;
      adapter.execute = async (sql, options) => {
        const result = await execute(sql, options);
        if (sql.includes("__dbt_test_result") || sql.includes("__dbt_batch_test_")) interrupted = true;
        return result;
      };
      const runResults = new RunResultsCollector(project, "test", {}, false, "duckdb");
      const counts = await runDataTests({
        project,
        profile,
        adapter,
        nodes: discovered.nodes,
        sourceNodes: discovered.sources,
        discovered,
        select: "orders",
        batchTests,
        runResults,
        isCancellationRequested: () => interrupted,
      });
      const completed = batchTests ? 2 : 1;
      assert.deepEqual(counts, { passed: completed, warned: 0, failed: 0 });
      assert.equal(runResults.results.filter((entry) => entry.status === "pass").length, completed);
      const skipped = runResults.results.filter((entry) => entry.status === "skipped");
      assert.equal(skipped.length, 4 - completed);
      assert.ok(skipped.every((entry) => entry.message === "Skipped because the command was interrupted"));
    }
    const discovered = await discoverProject(project, { partialParse: false });
    let interrupted = false;
    const rendered = [];
    const renderExecuting = TemplateRenderer.prototype.renderExecuting;
    t.mock.method(TemplateRenderer.prototype, "renderExecuting", async function (node, ...args) {
      const result = await renderExecuting.call(this, node, ...args);
      rendered.push(node.uniqueId);
      interrupted = true;
      return result;
    });
    const runResults = new RunResultsCollector(project, "test", {}, false, "duckdb");
    const counts = await runDataTests({
      project,
      profile,
      adapter: new DuckDbAdapter(),
      nodes: discovered.nodes,
      sourceNodes: discovered.sources,
      discovered,
      select: "orders",
      batchTests: true,
      runResults,
      isCancellationRequested: () => interrupted,
    });
    assert.deepEqual(counts, { passed: 0, warned: 0, failed: 0 });
    assert.equal(rendered.length, 1);
    assert.equal(runResults.results.filter((entry) => entry.status === "skipped").length, 4);
  });
});

test("stops later data-test batches after a failure when fail fast is enabled", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id, cast(null as varchar) as status union all select 1, null");
    await writeFile(
      path.join(projectDirectory, "models", "schema.yml"),
      [
        "version: 2",
        "models:",
        "  - name: orders",
        "    columns:",
        "      - name: id",
        "        data_tests: [unique, not_null]",
        "      - name: status",
        "        data_tests: [unique, not_null]",
      ].join("\n"),
    );
    const built = await invoke(["run", "--select", "orders"]);
    assert.equal(built.exitCode, 0, built.exception?.message);
    const result = await invoke(["test", "--select", "orders", "--batch-tests", "--fail-fast"]);
    assert.equal(result.exitCode, 1, result.exception?.message);
    const entries = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.equal(entries.filter((entry) => entry.status === "fail").length, 1);
    assert.equal(entries.filter((entry) => entry.status === "pass").length, 1);
    const skipped = entries.filter((entry) => entry.status === "skipped");
    assert.equal(skipped.length, 2);
    assert.ok(skipped.every((entry) => entry.message === "Skipped because fail-fast stopped execution"));
  });
});

test("reports missing discovery context for data and unit tests", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ projectDirectory, profilesDirectory }) => {
    await writeFile(
      path.join(projectDirectory, "models", "unit_tests.yml"),
      [
        "version: 2",
        "unit_tests:",
        "  - name: report_total",
        "    model: report",
        "    given: [{input: \"ref('orders')\", rows: [{id: 1}]}]",
        "    expect: {rows: [{total: 1}]}",
      ].join("\n"),
    );
    const project = await loadProject(projectDirectory);
    const profile = await loadProfile(project, { profilesDirectory });
    const discovered = await discoverProject(project, { partialParse: false });
    const runResults = new RunResultsCollector(project, "test", {}, false, "duckdb");
    const options = {
      project,
      profile,
      nodes: discovered.nodes,
      sourceNodes: discovered.sources,
      unitTests: discovered.unitTests,
      runResults,
    };
    const counts = await runDataTests({ ...options, adapter: new DuckDbAdapter(), resourceTypes: ["test"] });
    assert.deepEqual(counts, { passed: 0, warned: 0, failed: 2 });
    assert.ok(runResults.results.every((entry) => entry.status === "error" && entry.message.includes("Project discovery is required")));
    await assert.rejects(runDataTests({ ...options, adapter: new DuckDbAdapter(), resourceTypes: ["unit_test"] }), {
      code: "UNIT_TEST_CONTEXT_MISSING",
    });
  });
});

test("interprets warehouse data-test summaries and rejects invalid results", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ projectDirectory, profilesDirectory }) => {
    const testsDirectory = path.join(projectDirectory, "tests");
    await mkdir(testsDirectory);
    await writeFile(path.join(testsDirectory, "result_contract.sql"), "select 1 as id");
    const project = await loadProject(projectDirectory);
    const profile = await loadProfile(project, { profilesDirectory });
    const discovered = await discoverProject(project, { partialParse: false });
    for (const [rows, status, failures] of [
      [[[null, false, false]], "pass", 0],
      [[[1, true, false]], "fail", 1],
      [[[1, 1, 0]], "fail", 1],
      [[[1, "TRUE", "false"]], "fail", 1],
      [[[1, false, true]], "warn", 1],
      [[[1, 0, "TRUE"]], "warn", 1],
      [[], "error", null],
      [[[-1, false, false]], "error", null],
      [[["invalid", false, false]], "error", null],
    ]) {
      const adapter = new DuckDbAdapter();
      adapter.execute = async (sql) => {
        assert.match(sql, /__dbt_test_result/);
        return { rows };
      };
      const runResults = new RunResultsCollector(project, "test", {}, false, "duckdb");
      await runDataTests({
        project,
        profile,
        adapter,
        nodes: discovered.nodes,
        sourceNodes: discovered.sources,
        discovered,
        select: "result_contract",
        runResults,
      });
      assert.equal(runResults.results.length, 1);
      assert.equal(runResults.results[0].status, status, JSON.stringify(rows));
      assert.equal(runResults.results[0].failures, failures);
      if (status === "error") assert.match(runResults.results[0].message, /failure summary|non-negative number/);
    }
  });
});

test("prints configuration schemas and reports invalid man requests", async (t) => {
  const output = [];
  t.mock.method(console, "log", (...values) => output.push(values.join(" ")));
  for (const method of ["warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    const result = await invoke(["man", "--schema", "project", "--pre-schema", "profile"]);
    assert.equal(result.exitCode, 0, result.exception?.message);
    assert.equal(JSON.parse(output[0]).properties["config-version"].type, "integer");
    assert.ok(JSON.parse(output[1]).additionalProperties.anyOf);
    for (const args of [["man"], ["man", "extra"], ["man", "--schema", "missing"]]) {
      const invalid = await invoke(args);
      assert.equal(invalid.exception?.code, "CLI_USAGE", args.join(" "));
    }
  });
});

test("skips clone targets matching state and stops remaining clones on failure", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const run = await invoke(["run", "--select", "orders report"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    const state = path.join(projectDirectory, "state");
    await mkdir(state);
    const manifest = JSON.parse(await readFile(path.join(projectDirectory, "target", "manifest.json"), "utf8"));
    const statePath = path.join(state, "manifest.json");
    await writeFile(statePath, JSON.stringify(manifest));
    const unchanged = await invoke(["clone", "--state", state, "--select", "orders report", "--full-refresh"]);
    assert.equal(unchanged.exitCode, 0, unchanged.exception?.message);
    assert.equal(unchanged.result.filter((entry) => entry.status === "no-op").length, 2);

    manifest.nodes["model.workflow.orders"].alias = "missing_orders";
    manifest.nodes["model.workflow.orders"].relation_name = '"warehouse"."main"."missing_orders"';
    await writeFile(statePath, JSON.stringify(manifest));
    const failed = await invoke(["clone", "--state", state, "--select", "orders report", "--full-refresh", "--fail-fast", "--threads", "1"]);
    assert.equal(failed.success, false);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.ok(results.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "error"));
    assert.ok(results.some((entry) => entry.unique_id === "model.workflow.report" && entry.status === "skipped"));

    manifest.nodes["model.workflow.orders"].alias = "report";
    manifest.nodes["model.workflow.orders"].relation_name = '"warehouse"."main"."report"';
    await writeFile(statePath, JSON.stringify(manifest));
    t.mock.method(DuckDbAdapter.prototype, "createModel", async () => {
      throw "clone adapter unavailable";
    });
    const adapterFailure = await invoke(["clone", "--state", state, "--select", "orders", "--full-refresh"]);
    assert.equal(adapterFailure.success, false);
    const cloneResults = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.equal(cloneResults.find((entry) => entry.unique_id === "model.workflow.orders").message, "clone adapter unavailable");
  });
});

test("records documentation compilation errors and retries to the saved output directory", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select {{ missing_macro() }} as id");
    const result = await invoke(["docs", "generate", "--output-dir", "published"]);
    assert.equal(result.success, false);
    const artifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8"));
    assert.ok(artifact.results.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "error"));
    assert.ok(artifact.results.some((entry) => entry.unique_id === "model.workflow.report" && entry.status === "skipped"));
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id");
    const retried = await invoke(["retry"]);
    assert.equal(retried.exitCode, 0, retried.exception?.message);
    assert.match(await readFile(path.join(projectDirectory, "published", "index.html"), "utf8"), /workflow documentation/);
  });
});

test("compiles selected resources with variables and records failures in connected and offline projects", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const models = path.join(projectDirectory, "models");
    await writeFile(path.join(models, "broken.sql"), "select {{ missing_macro() }} as id");
    await writeFile(path.join(models, "dependent.sql"), "select * from {{ ref('broken') }}");
    await writeFile(path.join(models, "parameterized.sql"), "select {{ var('answer') }} as answer");
    await writeFile(path.join(models, "sources.yml"), "version: 2\nsources:\n  - name: raw\n    tables:\n      - name: events\n");
    const seeds = path.join(projectDirectory, "seeds");
    await mkdir(seeds);
    await writeFile(path.join(seeds, "countries.csv"), "id,name\n1,Country04\n");
    const options = ["compile", "--select", "broken dependent parameterized countries source:raw.events", "--exclude", "report", "--vars", "{answer: 42}"];
    for (const offline of [false, true]) {
      const result = await invoke(options, offline ? { profilesDirectory: path.join(projectDirectory, "missing-profiles") } : {});
      assert.equal(result.exitCode, 1, result.exception?.message);
      const entries = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
      const byId = new Map(entries.map((entry) => [entry.unique_id, entry]));
      assert.equal(byId.get("model.workflow.broken")?.status, "error");
      assert.equal(byId.get("model.workflow.dependent")?.status, "skipped");
      assert.match(byId.get("model.workflow.parameterized")?.compiled_code ?? "", /select 42 as answer/);
      assert.equal(byId.get("seed.workflow.countries")?.compiled_code, null);
      assert.equal(byId.has("model.workflow.report"), false);
    }
  });
});

test("resolves DuckDB flight naming for Python previews", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  t.mock.method(process.stdout, "write", () => true);
  const createPythonModel = DuckDbAdapter.prototype.createPythonModel;
  const submissions = [];
  t.mock.method(DuckDbAdapter.prototype, "createPythonModel", async function (options) {
    submissions.push(options);
    return createPythonModel.call(this, { ...options, config: { ...options.config, submission_method: "local" } });
  });
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    const interpreter = path.join(projectDirectory, "python-stub");
    await writeFile(
      interpreter,
      [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const config = JSON.parse(fs.readFileSync(process.argv[4], 'utf8'));",
        "fs.copyFileSync(config.refs[0][1], config.outputPath);",
      ].join("\n"),
      { mode: 0o700 },
    );
    const profilePath = path.join(profilesDirectory, "profiles.yml");
    const profile = await readFile(profilePath, "utf8");
    await writeFile(profilePath, profile + `      python_interpreter: ${JSON.stringify(interpreter)}\n`);
    await writeFile(
      path.join(projectDirectory, "macros", "flight.sql"),
      "{% macro duckdb__flight_name(parsed_model) %}{{ return('flight_' ~ parsed_model.get('name')) }}{% endmacro %}",
    );
    await writeFile(path.join(projectDirectory, "models", "python_orders.py"), "def model(dbt, session):\n    return dbt.ref('orders')\n");
    await writeFile(
      path.join(projectDirectory, "models", "python_schema.yml"),
      "version: 2\nmodels:\n  - name: python_orders\n    config:\n      submission_method: flight\n",
    );
    const run = await invoke(["run", "--select", "orders", "--no-write-index"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    const preview = await invoke(["show", "--select", "python_orders", "--output", "json"]);
    assert.equal(preview.exitCode, 0, preview.exception?.message ?? JSON.stringify(preview.result));
    assert.equal(submissions.at(-1).flightName, "flight_python_orders");
  });
});

test("resolves DuckDB flight naming when running Python models", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const submissions = [];
  t.mock.method(DuckDbAdapter.prototype, "createPythonModel", async function (options) {
    submissions.push(options);
    await this.execute(`CREATE TABLE ${this.renderRelation(options.outputRelation)} AS SELECT 42 AS id`);
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "python_orders.py"), "def model(dbt, session):\n    return dbt.ref('orders')\n");
    await writeFile(
      path.join(projectDirectory, "models", "python_schema.yml"),
      "version: 2\nmodels:\n  - name: python_orders\n    config:\n      submission_method: flight\n",
    );
    const macro = path.join(projectDirectory, "macros", "flight.sql");
    await writeFile(macro, "{% macro flight_name(parsed_model) %}{{ return('generic_' ~ parsed_model.get('name')) }}{% endmacro %}");
    const first = await invoke(["run", "--select", "python_orders"]);
    assert.equal(first.exitCode, 0, first.exception?.message ?? JSON.stringify(first.result));
    assert.equal(submissions.at(-1).flightName, "generic_python_orders");
    await writeFile(macro, "{% macro duckdb__flight_name(parsed_model) %}{{ return('duck_' ~ parsed_model.name) }}{% endmacro %}");
    const second = await invoke(["run", "--select", "python_orders"]);
    assert.equal(second.exitCode, 0, second.exception?.message ?? JSON.stringify(second.result));
    assert.equal(submissions.at(-1).flightName, "duck_python_orders");
  });
});

test("propagates variables, target paths and runtime flags to generated artifacts", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "parameterized.sql"), "select {{ var('answer') }} as answer");
    const result = await invoke([
      "run",
      "--select",
      "parameterized",
      "--vars",
      "{answer: 42}",
      "--target-path",
      "custom-target",
      "--full-refresh",
      "--empty",
      "--generate-info-schema",
      "--info-schema-dir",
      "custom-info",
    ]);
    assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
    const manifest = JSON.parse(await readFile(path.join(projectDirectory, "custom-target", "manifest.json"), "utf8"));
    assert.equal(manifest.nodes["model.workflow.parameterized"].compiled_code, "select 42 as answer");
    const results = JSON.parse(await readFile(path.join(projectDirectory, "custom-target", "run_results.json"), "utf8"));
    assert.equal(results.args.full_refresh, true);
    assert.equal(results.args.empty, true);
    assert.deepEqual(results.args.vars, { answer: 42 });
    const info = await invoke(["show", "--info", "dbt_rt.invocations", "--target-path", "custom-target", "--info-schema-dir", "custom-info"]);
    assert.equal(info.exitCode, 0, info.exception?.message);
  });
});

test("propagates CLI variables through project and warehouse commands", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  const output = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  t.mock.method(process.stdout, "write", (chunk) => {
    output.push(String(chunk));
    return true;
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(
      path.join(projectDirectory, "models", "orders.sql"),
      "select {{ var('first_id') }} as id, '{{ var('status') }}' as status union all select {{ var('first_id') + 1 }}, '{{ var('status') }}'",
    );
    await writeFile(
      path.join(projectDirectory, "macros", "cleanup.sql"),
      "{% macro create_audit() %}create or replace table variable_audit as select {{ var('first_id') }} as id{% endmacro %}",
    );
    await mkdir(path.join(projectDirectory, "seeds"));
    await writeFile(path.join(projectDirectory, "seeds", "customers.csv"), "id,name\n1,User01\n");
    await mkdir(path.join(projectDirectory, "snapshots"));
    await writeFile(
      path.join(projectDirectory, "snapshots", "order_history.sql"),
      "{% snapshot order_history %}{{ config(target_schema='main', unique_key='id', strategy='check', check_cols='all') }} select * from {{ ref('orders') }} {% endsnapshot %}",
    );
    const variables = ["--vars", "{first_id: 41, status: paid}"];
    for (const args of [
      ["parse"],
      ["compile", "--select", "orders"],
      ["seed"],
      ["run", "--select", "orders"],
      ["test"],
      ["snapshot"],
      ["build"],
      ["ls", "--select", "orders", "--output", "json"],
      ["docs", "generate"],
      ["run-operation", "create_audit"],
      ["compile", "--inline", "select {{ var('first_id') }} as id"],
      ["show", "--inline", "select * from variable_audit"],
    ]) {
      const result = await invoke([...args, ...variables]);
      assert.equal(result.exitCode, 0, `${args.join(" ")}: ${result.exception?.message ?? JSON.stringify(result.result)}`);
    }
    assert.deepEqual(tables.at(-1), [{ id: 41 }]);
    assert.ok(output.some((line) => line.includes('"unique_id":"model.workflow.orders"')));
    const manifest = JSON.parse(await readFile(path.join(projectDirectory, "target", "manifest.json"), "utf8"));
    assert.match(manifest.nodes["model.workflow.orders"].compiled_code, /select 41 as id, 'paid' as status/);
  });
});

test("applies console and file logging settings during project loading", async (t) => {
  for (const method of ["log", "warn", "error", "table", "debug"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const logPath = path.join(projectDirectory, "custom-logs");
    const result = await invoke(["parse"], {
      logPath,
      logFormat: "json",
      logLevel: "none",
      logFormatFile: "json",
      logLevelFile: "debug",
      debug: true,
      quiet: true,
      useColors: false,
      useColorsFile: false,
      sendAnonymousUsageStats: false,
      userSettingsFlags: { partial_parse: false, static_parser: false, indirect_selection: "cautious" },
    });
    assert.equal(result.exitCode, 0, result.exception?.message);
    const contents = await readFile(path.join(logPath, "dbt.log"), "utf8");
    const entries = contents
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(entries.length > 0);
    assert.ok(entries.every((entry) => typeof entry === "object"));
  });
});

test("resolves parse settings from the command, project, user settings, and profile", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    const projectPath = path.join(projectDirectory, "dbt_project.yml");
    const profilePath = path.join(profilesDirectory, "profiles.yml");
    const project = await readFile(projectPath, "utf8");
    const profile = await readFile(profilePath, "utf8");
    await writeFile(
      profilePath,
      `${profile}  config:\n    partial_parse: false\n    static_parser: false\n    use_colors: false\n    use_colors_file: false\n`,
    );
    const scenarios = [
      { expected: false },
      { userSettingsFlags: { partial_parse: true, static_parser: true, hints_enabled: false, use_colors: true, use_colors_file: true }, expected: true },
      { projectFlags: true, userSettingsFlags: { partial_parse: true, static_parser: true }, expected: false },
      { projectFlags: true, partialParse: true, staticParser: true, expected: true },
    ];
    for (const { projectFlags, expected, ...overrides } of scenarios) {
      await writeFile(
        projectPath,
        projectFlags
          ? `${project}flags:\n  partial_parse: false\n  static_parser: false\n  hints_enabled: true\n  use_colors: false\n  use_colors_file: false\n`
          : project,
      );
      const result = await invoke(["parse"], overrides);
      assert.equal(result.exitCode, 0, result.exception?.message);
      const performance = JSON.parse(await readFile(path.join(projectDirectory, "target", "perf_info.json"), "utf8"));
      assert.equal(performance.is_partial_parse_enabled, expected);
    }
    for (const overrides of [{ favorState: true }, { deferStateDirectory: "state" }, { defer: true, deferStateDirectory: "state" }]) {
      const result = await invoke(["parse"], overrides);
      assert.equal(result.exception?.code, "CLI_USAGE");
    }
  });
});

test("loads a parse project with explicit profile, logging, and runtime settings", async (t) => {
  for (const method of ["log", "warn", "error", "table", "debug"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    const result = await invoke(["parse"], {
      profileName: "workflow",
      targetName: "dev",
      threads: 3,
      vars: { region: "west" },
      targetPath: "target-coverage-settings",
      logPath: "logs/coverage-settings.log",
      logFormat: "json",
      logLevel: "debug",
      logFormatFile: "text",
      logLevelFile: "trace",
      otelFileName: "events.jsonl",
      otelParquetFileName: "events.parquet",
      exportToOtlp: false,
      sendAnonymousUsageStats: false,
      debug: true,
      quiet: false,
      useColors: false,
      useColorsFile: false,
      userSettingsFlags: { partial_parse: false, static_parser: false },
      partialParse: false,
      staticParser: false,
      hintsEnabled: false,
      noParallel: false,
      noVersionCheck: true,
      versionCheck: false,
    });
    assert.equal(result.exitCode, 0, result.exception?.message);
  });
});

test("records build errors for each test when a batch query fails", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(
      path.join(projectDirectory, "models", "schema.yml"),
      "version: 2\nmodels:\n  - name: orders\n    columns:\n      - name: id\n        data_tests: [not_null]\n      - name: status\n        data_tests: [not_null]\n",
    );
    const execute = DuckDbAdapter.prototype.execute;
    let failedBatches = 0;
    t.mock.method(DuckDbAdapter.prototype, "execute", async function (sql, options) {
      if (sql.includes("__dbt_batch_test_")) {
        failedBatches++;
        throw new Error("batch warehouse failure");
      }
      return execute.call(this, sql, options);
    });
    const built = await invoke(["build", "--select", "+report", "--batch-tests", "--skip-checks"]);
    assert.equal(built.exitCode, 1, built.exception?.message);
    assert.equal(failedBatches, 1);
    const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.equal(results.filter((entry) => entry.status === "error" && entry.message.includes("batch warehouse failure")).length, 2);
  });
});

test("applies a default selector and honors explicit selection and exclusion", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(
      path.join(projectDirectory, "selectors.yml"),
      ["selectors:", "  - name: orders_only", "    default: true", "    definition: orders", "  - name: reports", "    definition: report"].join("\n"),
    );
    const ids = (result) =>
      result.result
        .map((entry) => entry.unique_id)
        .filter((id) => id.startsWith("model."))
        .sort();
    const defaultRun = await invoke(["compile"]);
    assert.equal(defaultRun.exitCode, 0, defaultRun.exception?.message);
    assert.deepEqual(ids(defaultRun), ["model.workflow.orders"]);
    const named = await invoke(["compile", "--selector", "reports"]);
    assert.equal(named.exitCode, 0, named.exception?.message);
    assert.deepEqual(ids(named), ["model.workflow.report"]);
    const excluded = await invoke(["compile", "--exclude", "orders"]);
    assert.equal(excluded.exitCode, 0, excluded.exception?.message);
    assert.deepEqual(ids(excluded), ["model.workflow.report"]);
    const explicit = await invoke(["compile", "--select", "report"]);
    assert.equal(explicit.exitCode, 0, explicit.exception?.message);
    assert.deepEqual(ids(explicit), ["model.workflow.report"]);
  });
});

test("lists check metadata and paths in resource output", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const checks = path.join(projectDirectory, "checks");
    await mkdir(checks);
    await writeFile(
      path.join(checks, "properties.yml"),
      "version: 2\nchecks:\n  - name: quality\n    description: Order quality\n    config: {severity: warn}\n",
    );
    await writeFile(path.join(checks, "quality.sql"), "select 'model.workflow.orders' as unique_id");
    const output = [];
    const write = t.mock.method(process.stdout, "write", (chunk) => {
      output.push(String(chunk));
      return true;
    });
    try {
      const listed = await invoke(["list", "--select", "quality", "--output", "json", "--output-keys", "unique_id description config.severity"]);
      assert.equal(listed.exitCode, 0, listed.exception?.message);
      const record = JSON.parse(output.join("").trim());
      assert.equal(record.unique_id, "check.workflow.quality");
      assert.equal(record.description, "Order quality");
      assert.equal(record.config.severity, "warn");
      output.length = 0;
      const paths = await invoke(["list", "--select", "quality", "--output", "path"]);
      assert.equal(paths.exitCode, 0, paths.exception?.message);
      assert.match(output.join("").trim(), /quality\.sql$/);
    } finally {
      write.mock.restore();
    }
  });
});

test("runs tests with runtime SQL headers outside compatible batches", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id, 'open' as status, 11 as code union all select 2, 'paid', 22");
    await writeFile(
      path.join(projectDirectory, "models", "schema.yml"),
      [
        "version: 2",
        "models:",
        "  - name: orders",
        "    columns:",
        "      - name: id",
        "        data_tests: [unique]",
        "      - name: status",
        "        data_tests: [unique]",
        "      - name: code",
        "        data_tests: [unique]",
      ].join("\n"),
    );
    await writeFile(
      path.join(projectDirectory, "macros", "unique.sql"),
      [
        "{% test unique(model, column_name) %}",
        "{% if execute and column_name == 'id' %}{{ config(sql_header='-- runtime header') }}{% endif %}",
        "select {{ column_name }} from {{ model }} group by {{ column_name }} having count(*) > 1",
        "{% endtest %}",
      ].join("\n"),
    );
    const statements = [];
    const execute = DuckDbAdapter.prototype.execute;
    t.mock.method(DuckDbAdapter.prototype, "execute", async function (sql, options) {
      statements.push(sql);
      return execute.call(this, sql, options);
    });
    for (const command of ["build", "test"]) {
      statements.length = 0;
      const result = await invoke([command, "--select", "orders", "--batch-tests"]);
      assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
      const results = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
      assert.equal(results.filter((entry) => entry.status === "pass").length, 3);
      assert.equal(results.filter((entry) => entry.adapter_response?.batch_test_count === 2).length, 2);
      assert.ok(
        statements.some((statement) => statement.includes("-- runtime header")),
        command,
      );
    }
  });
});

test("uses a separate manifest for deferred relations and state selection", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const parsed = await invoke(["parse"]);
    assert.equal(parsed.exitCode, 0, parsed.exception?.message);
    const manifest = JSON.parse(await readFile(path.join(projectDirectory, "target", "manifest.json"), "utf8"));
    const state = path.join(projectDirectory, "state");
    const deferred = path.join(projectDirectory, "deferred");
    await mkdir(state);
    await mkdir(deferred);
    await writeFile(path.join(state, "manifest.json"), JSON.stringify(manifest));
    manifest.nodes["model.workflow.orders"].relation_name = '"archive"."orders_v1"';
    await writeFile(path.join(deferred, "manifest.json"), JSON.stringify(manifest));
    const compiled = await invoke(["compile", "--select", "report", "--state", state, "--defer-state", deferred, "--defer", "--favor-state"]);
    assert.equal(compiled.exitCode, 0, compiled.exception?.message);
    const sql = await readFile(path.join(projectDirectory, "target", "compiled", "workflow", "models", "report.sql"), "utf8");
    assert.match(sql, /"archive"\."orders_v1"/);
  });
});

test("reports deprecated CLI flags with distinct names", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  t.mock.method(process.stderr, "write", (chunk) => {
    warnings.push(String(chunk));
    return true;
  });
  for (const method of ["log", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    for (const [flags, expected] of [
      [["--old-a", "--old-a"], /flag --old-a has/],
      [["--old-a", "--old-b"], /flags --old-a and --old-b have/],
      [["--old-a", "--old-b", "--old-c"], /flags --old-a, --old-b, and --old-c have/],
    ]) {
      const result = await invoke(["parse"], { deprecatedCliFlags: flags, legacyRunCacheModeFlagUsed: true });
      assert.equal(result.exitCode, 0, result.exception?.message);
      assert.ok(
        warnings.some((message) => expected.test(message)),
        JSON.stringify(warnings),
      );
    }
    assert.ok(warnings.some((message) => message.includes("--state-mode")));
  });
});

test("reports invalid feature settings once per command", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  t.mock.method(process.stderr, "write", (chunk) => {
    warnings.push(String(chunk));
    return true;
  });
  for (const method of ["log", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    for (const command of ["parse", "help"]) {
      warnings.length = 0;
      const result = await invoke([command, "--feature", "unknown_test_flag=on", "--feature", "git_deps_fast_path=maybe"]);
      assert.equal(result.exitCode, 0, result.exception?.message);
      const featureWarnings = warnings.filter((message) => String(message).includes("[FeatureFlag]"));
      assert.equal(featureWarnings.length, 2);
      assert.ok(featureWarnings.some((message) => /Unknown feature flag 'unknown_test_flag'/.test(message)));
      assert.ok(featureWarnings.some((message) => /value must be a boolean/.test(message)));
    }
  });
});

test("reports invalid data test execution settings for each resource", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const tests = path.join(projectDirectory, "tests");
    await mkdir(tests);
    const settings = [
      ["bad_limit", "limit=-1", /limit must be a non-negative integer/],
      ["bad_calc", "fail_calc=42", /fail_calc must be a non-empty SQL expression/],
      ["bad_severity", "severity='other'", /severity must be warn or error/],
      ["bad_error", "error_if=42", /error_if must be a non-empty SQL expression/],
      ["bad_warn", "warn_if=' '", /warn_if must be a non-empty SQL expression/],
      ["bad_store", "store_failures='yes'", /store_failures must be a boolean/],
      ["bad_storage", "store_failures_as='other'", /store_failures_as must be ephemeral, table, or view/],
      ["bad_header", "sql_header=42", /sql_header must be a SQL string/],
    ];
    for (const [name, config] of settings) {
      await writeFile(path.join(tests, name + ".sql"), "{{ config(" + config + ") }} select 1 as id where false");
    }
    const result = await invoke(["test", "--select", settings.map(([name]) => name).join(" ")]);
    assert.equal(result.exitCode, 1, result.exception?.message);
    for (const [name, , message] of settings) {
      const entry = result.result.find((item) => item.unique_id === "test.workflow." + name);
      assert.equal(entry?.status, "error", name);
      assert.match(entry.message, message, name);
    }
  });
});

test("generates documentation without a profile and preserves compiled dependencies", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    await rm(path.join(profilesDirectory, "profiles.yml"));
    const generated = await invoke(["docs", "generate", "--generate-info-schema"]);
    assert.equal(generated.exitCode, 0, generated.exception?.message);
    const target = path.join(projectDirectory, "target");
    const manifest = JSON.parse(await readFile(path.join(target, "manifest.json"), "utf8"));
    const catalog = JSON.parse(await readFile(path.join(target, "catalog.json"), "utf8"));
    assert.ok(manifest.nodes["model.workflow.report"].depends_on.nodes.includes("model.workflow.orders"));
    assert.ok(catalog.nodes);
    assert.match(await readFile(path.join(target, "index.html"), "utf8"), /workflow/);
    const reused = await invoke(["docs", "generate", "--no-compile"]);
    assert.equal(reused.exitCode, 0, reused.exception?.message);
  });
});

test("generates documentation without running hooks and reuses artifacts", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    const run = (args) => invoke(args, { sendAnonymousUsageStats: false });
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    await rm(path.join(profilesDirectory, "profiles.yml"));
    for (const phase of ["on-run-start", "on-run-end"]) {
      await writeFile(projectFile, `${project}${phase}: ["select * from missing_hook_table"]\n`);
      const generated = await run(["docs", "generate"]);
      assert.equal(generated.exitCode, 0, generated.exception?.message ?? phase);
    }
    await writeFile(projectFile, project);
    const generated = await run(["docs", "generate"]);
    assert.equal(generated.exitCode, 0, generated.exception?.message);
    await writeFile(projectFile, `${project}on-run-start: ["select 1"]\n`);
    const reused = await run(["docs", "generate", "--no-compile"]);
    assert.equal(reused.exitCode, 0, reused.exception?.message);
    assert.match(await readFile(path.join(projectDirectory, "target", "index.html"), "utf8"), /workflow documentation/);
  });
});

test("routes programmatic command aliases and rejects invalid system commands", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const file = path.join(projectDirectory, "models", "alias.sql");
    await writeFile(file, "select  1 as id\n");
    const formatted = await invoke(["format", "models/alias.sql"], { command: "fmt" });
    assert.equal(formatted.exitCode, 0, formatted.exception?.message);
    assert.notEqual(await readFile(file, "utf8"), "select  1 as id\n");
    const invalid = await invoke(["system", "unknown"]);
    assert.equal(invalid.exception?.code, "CLI_USAGE");
  });
});

test("runs generic tests attached to sources", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(
      path.join(projectDirectory, "models", "sources.yml"),
      "version: 2\nsources:\n  - name: raw\n    schema: main\n    tables:\n      - name: raw_orders\n        identifier: orders\n        columns:\n          - name: id\n            data_tests: [not_null]\n",
    );
    const built = await invoke(["run", "--select", "orders"]);
    assert.equal(built.exitCode, 0, built.exception?.message);
    const tested = await invoke(["test", "--select", "source:raw.raw_orders"]);
    assert.equal(tested.exitCode, 0, tested.exception?.message ?? JSON.stringify(tested.result));
    assert.equal(tested.result.length, 1);
    assert.equal(tested.result[0].status, "pass");
  });
});

test("forwards explicit programmatic options through compilation", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const result = await invoke(["compile", "--select", "orders"], {
      profileName: "workflow",
      targetName: "dev",
      threads: 1,
      vars: {},
      stateSelectors: new Map(),
      namedSelectors: new Map(),
      targetPath: "target-programmatic-options",
      resourceType: "model",
      excludeResourceType: "snapshot",
      indirectSelection: "cautious",
      stateMode: "noop",
      manageState: false,
      noManageState: false,
      fullRefresh: true,
      empty: false,
      failFast: false,
      batchTests: false,
      staticAnalysis: "off",
      partialParse: false,
      staticParser: false,
      cacheSelectedOnly: false,
      populateCache: false,
      warnError: false,
      introspect: false,
      userSettingsFlags: {},
      noVersionCheck: true,
      versionCheck: false,
      writeJson: false,
      generateInfoSchema: false,
    });
    assert.equal(result.exitCode, 0, result.exception?.message);
    const compiled = await readFile(path.join(projectDirectory, "target-programmatic-options", "compiled", "workflow", "models", "orders.sql"), "utf8");
    assert.match(compiled, /select 1 as id/);
  });
});

test("resolves BigQuery target aliases in schema descriptions", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory, profilesDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "target_model.sql"), "select 1 as id");
    await writeFile(
      path.join(projectDirectory, "models", "target_model.yml"),
      'version: 2\nmodels:\n  - name: target_model\n    description: "{{ target.dataset }} / {{ target.project }}"\n',
    );
    for (const [extra, alias] of [
      ["", "analytics / warehouse"],
      ["      dataset: explicit_dataset\n      project: explicit_project\n", "explicit_dataset / explicit_project"],
    ]) {
      await writeFile(
        path.join(profilesDirectory, "profiles.yml"),
        `workflow:\n  target: dev\n  outputs:\n    dev:\n      type: bigquery\n      database: warehouse\n      schema: analytics\n${extra}`,
      );
      const result = await invoke(["parse"], { partialParse: false });
      assert.equal(result.exitCode, 0, result.exception?.message);
      const manifest = JSON.parse(await readFile(path.join(projectDirectory, "target", "manifest.json"), "utf8"));
      assert.equal(manifest.nodes["model.workflow.target_model"].description, alias);
    }
  });
});

test("previews selected SQL models and validates the selection count", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const run = await invoke(["run", "--select", "orders"]);
    assert.equal(run.exitCode, 0, run.exception?.message);
    const preview = await invoke(["show", "--select", "report"]);
    assert.equal(preview.exitCode, 0, preview.exception?.message);
    assert.deepEqual(tables.at(-1), [{ total: 2 }]);
    await writeFile(path.join(projectDirectory, "models", "ephemeral_preview.sql"), "{{ config(materialized='ephemeral') }} select 7 as id");
    const ephemeral = await invoke(["show", "--select", "ephemeral_preview"]);
    assert.equal(ephemeral.exitCode, 0, ephemeral.exception?.message);
    assert.deepEqual(tables.at(-1), [{ id: 7 }]);
    for (const selection of ["missing_model", "report ephemeral_preview"]) {
      const invalid = await invoke(["show", "--select", selection]);
      assert.equal(invalid.exception?.code, "SHOW_SELECTION_COUNT", selection);
    }
    await writeFile(path.join(projectDirectory, "models", "empty_preview.sql"), "{{ '' }}");
    const empty = await invoke(["show", "--select", "empty_preview"]);
    assert.equal(empty.exception?.code, "EMPTY_MODEL");
  });
});

test("previews analyses and singular tests without treating them as relations", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await mkdir(path.join(projectDirectory, "analyses"));
    await mkdir(path.join(projectDirectory, "tests"));
    await writeFile(path.join(projectDirectory, "analyses", "order_summary.sql"), "select 7 as total");
    await writeFile(path.join(projectDirectory, "tests", "order_check.sql"), "select 9 as invalid_id");
    for (const [name, type, uniqueId, limit, rows] of [
      ["order_summary", "analysis", "analysis.workflow.order_summary", "1", 1],
      ["order_check", "test", "test.workflow.order_check", "0", 0],
    ]) {
      const result = await invoke(["show", "--select", name, "--resource-type", type, "--limit", limit]);
      assert.equal(result.exitCode, 0, result.exception?.message);
      const artifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8"));
      assert.equal(artifact.results.length, 1);
      assert.equal(artifact.results[0].unique_id, uniqueId);
      assert.equal(artifact.results[0].relation_name, null);
      assert.equal(artifact.results[0].adapter_response.rows_returned, rows);
    }
  });
});

test("records failed preview queries before closing the connection", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "missing_relation.sql"), "select * from absent_preview_table");
    for (const [args, uniqueId] of [
      [["show", "--select", "missing_relation"], "model.workflow.missing_relation"],
      [["show", "--inline", "select * from absent_preview_table"], "model.workflow.__inline__"],
    ]) {
      const result = await invoke(args);
      assert.match(result.exception?.message ?? "", /absent_preview_table/);
      const artifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8"));
      assert.equal(artifact.results[0].unique_id, uniqueId);
      assert.equal(artifact.results[0].status, "error");
      assert.match(artifact.results[0].message, /absent_preview_table/);
    }
    const recovered = await invoke(["show", "--inline", "select 1 as id"]);
    assert.equal(recovered.exitCode, 0, recovered.exception?.message);
  });
});

test("validates preview selection and lists only requested resource types", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const output = [];
  t.mock.method(process.stdout, "write", (chunk) => {
    output.push(String(chunk));
    return true;
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    const missingSelection = await invoke(["show"]);
    assert.equal(missingSelection.exception?.code, "CLI_USAGE");
    assert.match(missingSelection.exception?.message ?? "", /show requires --select or --inline/);

    for (const selection of [
      ["--select", "orders"],
      ["--inline", "select 1"],
      ["--selector", "orders"],
    ]) {
      const conflictingSelection = await invoke(["show", "--info", "models", ...selection]);
      assert.equal(conflictingSelection.exception?.code, "CLI_USAGE");
      assert.match(conflictingSelection.exception?.message ?? "", /Use --info by itself/);
    }

    output.length = 0;
    const listed = await invoke(["list", "--resource-type", "model", "--output", "name"]);
    assert.equal(listed.exitCode, 0, listed.exception?.message);
    assert.deepEqual(output.join("").trim().split("\n").sort(), ["workflow.orders", "workflow.report"]);

    const parsed = await invoke(["parse", "--generate-info-schema"]);
    assert.equal(parsed.exitCode, 0, parsed.exception?.message);
    const schemaDirectory = path.join(projectDirectory, "target", "info_schema", "v1");
    for (const name of ["dbt.models.parquet", "dbt.metrics.parquet"]) {
      assert.ok((await lstat(path.join(schemaDirectory, name))).size > 0, name);
    }
  });
});

test("reports malformed and missing batch test results for each selected test", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const execute = DuckDbAdapter.prototype.execute;
  let batchRows;
  let batches = 0;
  t.mock.method(DuckDbAdapter.prototype, "execute", async function (sql, options) {
    if (sql.includes("__dbt_batch_test_")) {
      batches++;
      const rows = batchRows(sql);
      return { columns: ["unique_id", "failures"], rows, rowCount: rows.length };
    }
    return execute.call(this, sql, options);
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(
      path.join(projectDirectory, "models", "schema.yml"),
      "version: 2\nmodels:\n  - name: orders\n    columns:\n      - name: id\n        data_tests: [not_null]\n      - name: status\n        data_tests: [not_null]\n",
    );
    for (const [rows, message] of [
      [() => [], /did not return/],
      [() => [["", 0]], /invalid result row/],
      [() => [["test.invalid", -1]], /invalid result row/],
      [() => [["test.invalid", Number.NaN]], /invalid result row/],
      [(sql) => [[sql.match(/SELECT '([^']+)' AS unique_id/)[1], 0]], /did not return/],
    ]) {
      batchRows = rows;
      for (const command of ["build", "test"]) {
        batches = 0;
        const result = await invoke([command, "--select", "orders", "--batch-tests"]);
        assert.equal(result.exitCode, 1, `${command}: ${result.exception?.message}`);
        assert.equal(batches, 1);
        const artifact = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8"));
        const errors = artifact.results.filter((entry) => entry.unique_id.startsWith("test.") && entry.status === "error");
        assert.equal(errors.length, 2);
        for (const entry of errors) assert.match(entry.message, message);
      }
    }
  });
});

test("exposes built relation schemas only for executing commands", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  const tables = [];
  t.mock.method(console, "table", (rows) => tables.push(rows));
  await fixture(async ({ invoke, projectDirectory }) => {
    const projectFile = path.join(projectDirectory, "dbt_project.yml");
    const project = await readFile(projectFile, "utf8");
    const hook =
      "insert into hook_events values ('{{ flags.WHICH }}', '{{ schemas | join(',') }}', {{ database_schemas | length }}, {{ results | length }}, '{{ results[0].node.resource_type }}')";
    await writeFile(
      projectFile,
      `${project}on-run-start:\n  - create table if not exists hook_events (command varchar, schemas varchar, pairs integer, results integer, kind varchar)\non-run-end:\n  - ${JSON.stringify(hook)}\n`,
    );
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "{{ config(schema='sales') }} select 1 as id");
    for (const command of ["compile", "run"]) {
      const result = await invoke([command, "--select", "orders"]);
      assert.equal(result.exitCode, 0, result.exception?.message);
    }
    const shown = await invoke(["show", "--inline", "select * from hook_events order by command"]);
    assert.equal(shown.exitCode, 0, shown.exception?.message);
    assert.deepEqual(tables[0], [{ command: "run", schemas: "main,main_sales", pairs: 2, results: 1, kind: "model" }]);
  });
});

test("filters build and test results by resource type and validates source commands", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "select 1 as id, 'open' as status union all select 2, 'paid'");
    const source = await invoke(["source"]);
    assert.equal(source.exception?.code, "CLI_USAGE");
    assert.match(source.exception.message, /source freshness/);

    const artifact = async () => JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    for (const [args, expectedType] of [
      [["build", "--resource-type", "model"], "model."],
      [["build", "--resource-type", "test"], "test."],
      [["test", "--resource-type", "model"], undefined],
      [["seed", "--resource-type", "model"], undefined],
    ]) {
      const result = await invoke(args);
      assert.equal(result.exitCode, 0, args.join(" ") + ": " + result.exception?.message);
      const results = await artifact();
      if (expectedType) {
        assert.ok(results.length > 0);
        assert.ok(results.every((entry) => entry.unique_id.startsWith(expectedType)));
      } else assert.deepEqual(results, []);
    }
  });
});

test("reports invalid information schema show options", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke }) => {
    for (const [options, message] of [
      [{ infoView: "" }, /requires an Information Schema view/],
      [{ infoView: "dbt.models", output: "csv" }, /Unsupported show output/],
      [{ infoView: "dbt.models", limit: -1 }, /--limit must be a non-negative integer/],
      [{ inline: "{{ info_schema('models') }}", select: "orders" }, /--inline or --select/],
      [{ inline: "{{ info_schema('models') }}", output: "csv" }, /Unsupported show output/],
    ]) {
      const result = await invoke(["show"], options);
      assert.equal(result.exception?.code, "CLI_USAGE", JSON.stringify(options));
      assert.match(result.exception.message, message);
    }
  });
});

test("continues downstream models when a failed parent opts into continuation", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    await writeFile(path.join(projectDirectory, "models", "orders.sql"), "{{ config(on_error='continue') }}\nselect * from missing_parent_table");
    await writeFile(path.join(projectDirectory, "models", "report.sql"), "-- depends_on: {{ ref('orders') }}\nselect 42 as total");
    const result = await invoke(["run", "--select", "+report", "--threads", "1"]);
    assert.equal(result.success, false);
    const entries = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
    assert.ok(entries.some((entry) => entry.unique_id === "model.workflow.orders" && entry.status === "error"));
    assert.ok(entries.some((entry) => entry.unique_id === "model.workflow.report" && entry.status === "success"));
  });
});

test("continues builds after warnings and stops after failed tests with fail fast", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, projectDirectory }) => {
    const tests = path.join(projectDirectory, "tests");
    await mkdir(tests);
    await writeFile(path.join(tests, "a_warning.sql"), "{{ config(severity='warn') }} select 1 as id");
    await writeFile(path.join(tests, "b_failure.sql"), "select 1 as id");
    await writeFile(path.join(tests, "c_passing.sql"), "select 1 as id where false");
    for (const failFast of [false, true]) {
      const result = await invoke(["build", "--select", "a_warning b_failure c_passing", "--threads", "1", ...(failFast ? ["--fail-fast"] : [])]);
      assert.equal(result.exitCode, 1);
      const entries = JSON.parse(await readFile(path.join(projectDirectory, "target", "run_results.json"), "utf8")).results;
      const status = (name) => entries.find((entry) => entry.unique_id === `test.workflow.${name}`)?.status;
      assert.equal(status("a_warning"), "warn");
      assert.equal(status("b_failure"), "fail");
      assert.equal(status("c_passing"), failFast ? "skipped" : "pass");
    }
  });
});

test("suggests state reuse for large builds when hints are enabled", async (t) => {
  for (const method of ["log", "warn", "error", "table"]) t.mock.method(console, method, () => {});
  const output = [];
  const write = t.mock.method(process.stdout, "write", (chunk) => {
    output.push(String(chunk));
    return true;
  });
  await fixture(async ({ invoke, projectDirectory }) => {
    const home = path.dirname(projectDirectory);
    t.mock.method(os, "homedir", () => home);
    const models = path.join(projectDirectory, "models", "generated");
    await mkdir(models);
    await Promise.all(Array.from({ length: 101 }, (_, index) => writeFile(path.join(models, `model_${index}.sql`), "select 1 as id")));
    await writeFile(path.join(projectDirectory, "models", "hint_target.sql"), "select 1 as id");
    const timestamp = path.join(home, ".dbt", "hint_ts.json");
    for (const [flag, expected] of [
      ["--no-hints-enabled", 0],
      ["--hints-enabled", 1],
      ["--hints-enabled", 1],
    ]) {
      const result = await invoke(["build", "--select", "hint_target", flag]);
      assert.equal(result.exitCode, 0, result.exception?.message);
      const hints = output.filter((message) => message.includes("[HINT]"));
      assert.equal(hints.length, expected);
      if (expected) {
        assert.match(hints[0], /use state to skip models/);
        assert.ok(JSON.parse(await readFile(timestamp, "utf8")).reuse_relations_on_too_many_models);
      } else {
        await assert.rejects(readFile(timestamp, "utf8"), { code: "ENOENT" });
      }
    }
  });
  write.mock.restore();
});

test("embedded builds leave host logs and signal listeners alone during execution", async (t) => {
  const host = [];
  t.mock.method(console, "log", (message) => host.push(message));
  const methods = ["log", "info", "debug", "warn", "error"];
  const originals = methods.map((name) => console[name]);
  const listeners = process.listeners("SIGINT");
  const create = DuckDbAdapter.prototype.createModel;
  const output = [];
  const runner = new DbtRunner({ onOutput: (stream, text) => output.push([stream, text]) });
  t.mock.method(DuckDbAdapter.prototype, "createModel", async function (model) {
    assert.deepEqual(
      methods.map((name) => console[name]),
      originals,
    );
    assert.deepEqual(process.listeners("SIGINT"), listeners);
    console.log("host-only-marker");
    return create.call(this, model);
  });
  await fixture(async ({ projectDirectory, profilesDirectory }) => {
    const options = { projectDirectory, profilesDirectory, sendAnonymousUsageStats: false };
    const result = await runner.invoke(["run", "--select", "orders"], options);
    assert.equal(result.success, true, result.exception?.message);
    assert.deepEqual(host, ["host-only-marker"]);
    const file = await readFile(path.join(projectDirectory, "logs", "dbt.log"), "utf8");
    assert.match(file, /orders/);
    assert.doesNotMatch(file, /host-only-marker/);
    assert.ok(output.some(([stream, text]) => stream === "stdout" && text.includes("orders")));
    assert.ok(output.every(([, text]) => !text.includes("host-only-marker")));
    const failed = await runner.invoke(["run"], { ...options, limit: 42 });
    assert.equal(failed.success, false);
    assert.deepEqual(
      methods.map((name) => console[name]),
      originals,
    );
    assert.deepEqual(process.listeners("SIGINT"), listeners);
  });
});
