import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { runSqlQualityCommand } from "../dist/cli/sql-quality.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

const execFile = promisify(execFileCallback);

test("reports a cyclic SQL style configuration path", { skip: process.platform === "win32" }, async () => {
  await withProject(async (project) => {
    const config = path.join(project.root, ".sqlfluff");
    await rm(config);
    await symlink(".sqlfluff", config);
    await assert.rejects(runSqlQualityCommand(args("lint"), project), { code: "ELOOP" });
  });
});

test("rejects SQL paths that resolve to device files", { skip: process.platform !== "linux" }, async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "device.sql");
    await symlink("/dev/null", file);
    await assert.rejects(runSqlQualityCommand(args("format", { positional: [file] }), project), {
      code: "CLI_USAGE",
      message: /not a regular file or directory/,
      filePath: file,
    });
  });
});

async function withProject(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-sql-quality-"));
  const project = { root, configPath: path.join(root, "dbt_project.yml"), config: { name: "test_project", raw: { flags: {} } } };
  try {
    await writeFile(path.join(root, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\n");
    return await run(project);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function args(command, values = {}) {
  return { command, positional: [], ...values };
}

async function capture(run) {
  const logs = [];
  const errors = [];
  const oldLog = console.log;
  const oldError = console.error;
  console.log = (...values) => logs.push(values.join(" "));
  console.error = (...values) => errors.push(values.join(" "));
  try {
    return { value: await run(), logs, errors };
  } finally {
    console.log = oldLog;
    console.error = oldError;
  }
}

test("lints layout, capitalization, and dbt SQL rules and fixes configured capitalization", async () => {
  await withProject(async (project) => {
    const sqlPath = path.join(project.root, "models", "quality.sql");
    await mkdir(path.dirname(sqlPath), { recursive: true });
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      [
        "[sqlfluff]",
        "dialect = postgres",
        "templater = dbt",
        "max_line_length = 45",
        "[sqlfluff:rules:capitalisation.keywords]",
        "capitalisation_policy = upper",
        "[sqlfluff:rules:capitalisation.functions]",
        "extended_capitalisation_policy = upper",
        "[sqlfluff:rules:capitalisation.identifiers]",
        "extended_capitalisation_policy = snake",
        "[sqlfluff:rules:capitalisation.literals]",
        "capitalisation_policy = upper",
        "[sqlfluff:rules:capitalisation.types]",
        "extended_capitalisation_policy = upper",
      ].join("\n"),
    );
    const source = [
      "with base as (select cast(id as int) from {{ ref('base') }})",
      "select lower(id) as mixedAlias, false as flag",
      "from raw_schema.orders o",
      "join other_schema.items i on o.id = i.id or o.flag = i.flag",
      "where lower(name) = 'x' and o.name like '%bad'",
      "select * from {{ source('raw', 'outside_cte') }}",
    ].join("\n");
    await writeFile(sqlPath, source);

    const linted = await capture(() =>
      runSqlQualityCommand(
        args("lint", {
          positional: ["models/quality.sql"],
          rules: "CP01,CP02,CP03,CP04,CP05,LT01,LT02,LT05,LT12,DBT01,DBT02,DBT03,DBT04,DBT05",
          output: "json",
        }),
        project,
      ),
    );
    assert.equal(linted.value, 1);
    const diagnostics = JSON.parse(linted.logs[0]);
    const codes = new Set(diagnostics.map((entry) => entry.code));
    for (const code of ["CP01", "CP02", "CP03", "CP04", "CP05", "LT01", "LT05", "LT12", "DBT01", "DBT02", "DBT03", "DBT04", "DBT05"])
      assert.equal(codes.has(code), true, code);

    const fixed = await capture(() =>
      runSqlQualityCommand(
        args("lint", { positional: ["models/quality.sql"], rules: "CP01,CP02,CP03,CP04,CP05", fix: true, output: "github-annotation" }),
        project,
      ),
    );
    assert.equal(fixed.value, 1);
    assert.equal(fixed.logs.length, 2);
    assert.ok(fixed.logs.every((entry) => entry.includes("[CP02]")));
    const afterFix = await readFile(sqlPath, "utf8");
    assert.match(afterFix, /SELECT/);
    assert.match(afterFix, /LOWER/);
    assert.match(afterFix, /mixed_alias/);
    assert.match(afterFix, /FALSE/);
    assert.match(afterFix, /INT/);
  });
});

test("formats files, honors ignore and Jinja extension rules, and validates requested paths", async () => {
  await withProject(async (project) => {
    project.config.raw.flags.allow_jinja_file_extensions = true;
    const models = path.join(project.root, "models");
    await mkdir(path.join(models, "ignored"), { recursive: true });
    await mkdir(path.join(models, "generated"), { recursive: true });
    await writeFile(path.join(models, "simple.sql"), "select a,b from t");
    await writeFile(path.join(models, "template.SQL.J2"), "select {{ var('value') }} from t\n");
    await writeFile(path.join(models, "ignored", "skip.sql"), "select  1\n");
    await writeFile(path.join(models, "generated", "keep.sql"), "select  2\n");
    await writeFile(path.join(project.root, ".sqlfluffignore"), "models/ignored/**\nmodels/generated/**\n!models/generated/keep.sql\n");
    await writeFile(path.join(project.root, "target", "build.sql"), "select  3\n").catch(async () => {
      await mkdir(path.join(project.root, "target"), { recursive: true });
      await writeFile(path.join(project.root, "target", "build.sql"), "select  3\n");
    });

    const check = await capture(() => runSqlQualityCommand(args("format", { check: true, positional: ["models"] }), project));
    assert.equal(check.value, 1);
    assert.deepEqual(check.logs, [
      "models/generated/keep.sql needs formatting",
      "models/simple.sql needs formatting",
      "models/template.SQL.J2 needs formatting",
    ]);
    assert.deepEqual(check.errors, ["Formatting check failed for 3 SQL files."]);
    const formatted = await capture(() => runSqlQualityCommand(args("format", { positional: ["models"] }), project));
    assert.equal(formatted.value, 0);
    assert.deepEqual(formatted.logs, ["Formatted models/generated/keep.sql", "Formatted models/simple.sql", "Formatted models/template.SQL.J2"]);
    assert.match(await readFile(path.join(models, "simple.sql"), "utf8"), /select\n/);

    const jinjaFile = await capture(() => runSqlQualityCommand(args("format", { positional: ["models/template.SQL.J2"] }), project));
    assert.equal(jinjaFile.value, 0);
    assert.equal(jinjaFile.logs[0], "All 1 SQL file is formatted.");
    const noJinjaProject = { ...project, config: { ...project.config, raw: { flags: {} } } };
    const excluded = await capture(() => runSqlQualityCommand(args("format", { positional: ["models/template.SQL.J2"] }), noJinjaProject));
    assert.equal(excluded.value, 0);
    assert.equal(excluded.logs[0], "All 0 SQL files are formatted.");

    await assert.rejects(runSqlQualityCommand(args("format", { positional: ["../outside.sql"] }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("format", { positional: ["missing.sql"] }), project), { code: "SQL_FILE_NOT_FOUND" });
    await assert.rejects(runSqlQualityCommand(args("format", { positional: ["models/simple.sql"], configPath: "missing.ini" }), project), {
      code: "SQL_STYLE_CONFIG_INVALID",
    });
  });
});

test("checks changed Git paths and rejects unsupported command and style options", async () => {
  await withProject(async (project) => {
    const models = path.join(project.root, "models");
    await mkdir(models, { recursive: true });
    await writeFile(path.join(models, "changed.sql"), "select 1\n");
    await writeFile(path.join(models, "deleted.sql"), "select 2\n");
    await writeFile(path.join(models, "rename_old.sql"), "select 3\n");
    await execFile("git", ["init", "--quiet", "-b", "main"], { cwd: project.root });
    await execFile("git", ["config", "user.email", "dbt-quality@example.test"], { cwd: project.root });
    await execFile("git", ["config", "user.name", "SQL quality test"], { cwd: project.root });
    await execFile("git", ["add", "."], { cwd: project.root });
    await execFile("git", ["commit", "--quiet", "-m", "baseline"], { cwd: project.root });
    await writeFile(path.join(models, "changed.sql"), "select 4\n");
    await rm(path.join(models, "deleted.sql"));
    await rename(path.join(models, "rename_old.sql"), path.join(models, "rename_new.sql"));
    await writeFile(path.join(models, "new.sql"), "select 5\n");
    await execFile("git", ["add", "-A"], { cwd: project.root });

    const changed = await capture(() => runSqlQualityCommand(args("lint", { changed: true, rules: "CP99", output: "human" }), project));
    assert.equal(changed.value, 0);
    assert.deepEqual(changed.logs, ["0 issues in 3 SQL files"]);

    await assert.rejects(runSqlQualityCommand(args("unknown"), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("lint", { select: ["model"] }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("lint", { layout: ["indent=2"] }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("format", { rules: "CP01" }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("lint", { check: true }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("format", { output: "json" }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("lint", { output: "xml" }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("format", { layout: ["indent"] }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("format", { layout: ["indent=17"] }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("format", { layout: ["commas=middle"] }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("format", { layout: ["line-length=10"] }), project), { code: "CLI_USAGE" });
    await assert.rejects(runSqlQualityCommand(args("format", { layout: ["unknown=true"] }), project), { code: "CLI_USAGE" });
  });
});

test("lints only changed files in a nested project with unusual Git paths", async () => {
  await withProject(async (repository) => {
    const root = path.join(repository.root, "project");
    const models = path.join(root, "models");
    await mkdir(models, { recursive: true });
    const project = { ...repository, root };
    const names = ["unchanged.sql", "é.sql", "line\nbreak.sql", 'quote"name.sql', "old -> name.sql", "deleted.sql"];
    for (const name of names) await writeFile(path.join(models, name), "select * from original.table\n");
    await writeFile(path.join(repository.root, "outside.sql"), "select * from original.table\n");
    await execFile("git", ["init", "--quiet", "-b", "main"], { cwd: repository.root });
    await execFile("git", ["config", "user.email", "dbt-quality@example.test"], { cwd: repository.root });
    await execFile("git", ["config", "user.name", "SQL quality test"], { cwd: repository.root });
    await execFile("git", ["add", "."], { cwd: repository.root });
    await execFile("git", ["commit", "--quiet", "-m", "chore: initialize fixture"], { cwd: repository.root });
    const lint = () => capture(() => runSqlQualityCommand(args("lint", { changed: true, rules: "DBT05", output: "json" }), project));
    const clean = await capture(() => runSqlQualityCommand(args("lint", { changed: true, rules: "DBT05", output: "human" }), project));
    assert.deepEqual(clean.logs, ["0 issues in 0 SQL files"]);

    for (const name of names.slice(1, 4)) await writeFile(path.join(models, name), "select * from changed.table\n");
    await execFile("git", ["mv", "--", "models/old -> name.sql", "models/new -> name.sql"], { cwd: root });
    await rm(path.join(models, "deleted.sql"));
    await writeFile(path.join(models, "new file.sql"), "select * from changed.table\n");
    await writeFile(path.join(repository.root, "outside.sql"), "select * from changed.table\n");
    const changed = await lint();
    assert.equal(changed.value, 1);
    assert.deepEqual(
      JSON.parse(changed.logs[0])
        .map((entry) => entry.file)
        .sort(),
      ["é.sql", "line\nbreak.sql", 'quote"name.sql', "new -> name.sql", "new file.sql"].map((name) => "models/" + name).sort(),
    );
  });
});

test("validates SQL style config values and supported formatting dialects", async () => {
  await withProject(async (project) => {
    await writeFile(path.join(project.root, "query.sql"), "select a,b from t\n");
    const invalidConfigs = [
      "[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = title\n",
      "[sqlfluff:rules:capitalisation.identifiers]\nextended_capitalisation_policy = kebab\n",
      "[sqlfluff:rules:capitalisation.identifiers]\nunquoted_identifiers_policy = selected\n",
      "[sqlfluff:rules:capitalisation.keywords]\nignore_words_regex = [\n",
      "[sqlfluff]\nrender_variant_limit = 0\n",
      "[dbt]\njinja_render_mode = unknown\n",
      "[sqlfluff]\ndialect = ansi\n",
    ];
    for (const config of invalidConfigs) {
      await writeFile(path.join(project.root, ".sqlfluff"), `[sqlfluff]\ntemplater = dbt\n${config}`);
      await assert.rejects(runSqlQualityCommand(args("format"), project), (error) =>
        ["SQL_STYLE_CONFIG_INVALID", "SQL_DIALECT_UNSUPPORTED"].includes(error.code),
      );
    }
    await writeFile(path.join(project.root, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\nmax_line_length = 0\n[sqlfluff:indentation]\ntab_space_size = 0\n");
    const result = await capture(() => runSqlQualityCommand(args("format", { layout: ["indent=2", "commas=leading", "line-length=40"] }), project));
    assert.equal(result.value, 0);
    assert.equal(result.logs.length, 1);
    assert.match(await readFile(path.join(project.root, "query.sql"), "utf8"), /, /);
  });
});

test("classifies aliases and SQL types across unquoted identifier policies", async () => {
  await withProject(async (project) => {
    const sqlPath = path.join(project.root, "aliases.sql");
    await writeFile(
      sqlPath,
      [
        "CREATE TABLE TableName (Id INT, nested ARRAY<VARCHAR>, amount NUMERIC(8,2));",
        "SELECT LOWER(Base_Id) AS ColumnAlias FROM schema_name.table_name AS TableAlias WHERE value = TRUE AND RegexIgnored = ignored;",
        "SELECT CAST(id AS INTEGER) FROM source_table;",
      ].join("\n"),
    );
    const cases = [
      { policy: "all", minimum: 5 },
      { policy: "aliases", minimum: 2 },
      { policy: "column_aliases", minimum: 1 },
      { policy: "table_aliases", minimum: 1 },
    ];
    for (const { policy, minimum } of cases) {
      await writeFile(
        path.join(project.root, ".sqlfluff"),
        [
          "[sqlfluff]",
          "templater = dbt",
          "dialect = sql",
          "rules = CP01,CP02,CP03,CP04,CP05",
          "[sqlfluff:rules:capitalisation.keywords]",
          "capitalisation_policy = lower",
          "[sqlfluff:rules:capitalisation.functions]",
          "extended_capitalisation_policy = camel",
          "[sqlfluff:rules:capitalisation.identifiers]",
          "extended_capitalisation_policy = upper",
          "unquoted_identifiers_policy = " + policy,
          "ignore_words = ignored",
          "ignore_words_regex = ^Regex",
          "[sqlfluff:rules:capitalisation.literals]",
          "capitalisation_policy = lower",
          "[sqlfluff:rules:capitalisation.types]",
          "extended_capitalisation_policy = pascal",
        ].join("\n"),
      );
      const result = await capture(() => runSqlQualityCommand(args("lint", { positional: ["aliases.sql"], output: "json" }), project));
      const diagnostics = JSON.parse(result.logs[0]);
      assert.ok(diagnostics.filter((entry) => entry.code === "CP02").length >= minimum, policy);
      assert.ok(
        diagnostics.some((entry) => entry.code === "CP01"),
        policy,
      );
      assert.ok(
        diagnostics.some((entry) => entry.code === "CP04"),
        policy,
      );
    }
  });
});

test("distinguishes implicit column and table aliases in parsed SQL", async () => {
  await withProject(async (project) => {
    const source = "SELECT customer_id CustomerAlias FROM orders OrderAlias JOIN customers CustomerTable ON 1 = 1\n";
    await writeFile(path.join(project.root, "aliases.sql"), source);
    for (const [policy, expected] of [
      ["column_aliases", ["CustomerAlias"]],
      ["table_aliases", ["OrderAlias", "CustomerTable"]],
      ["aliases", ["CustomerAlias", "OrderAlias", "CustomerTable"]],
    ]) {
      await writeFile(
        path.join(project.root, ".sqlfluff"),
        `[sqlfluff]\ntemplater = dbt\ndialect = postgres\nrules = CP02\n[sqlfluff:rules:capitalisation.identifiers]\nextended_capitalisation_policy = lower\nunquoted_identifiers_policy = ${policy}\n`,
      );
      const result = await capture(() => runSqlQualityCommand(args("lint", { positional: ["aliases.sql"], output: "json" }), project));
      const diagnostics = JSON.parse(result.logs[0]);
      assert.deepEqual(
        diagnostics.map((entry) => source.slice(entry.column - 1).match(/^\w+/)?.[0]),
        expected,
        policy,
      );
    }
  });
});

test("renders turbo Jinja variants and formats protected expressions", async () => {
  await withProject(async (project) => {
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      ["[sqlfluff]", "templater = dbt", "dialect = postgres", "rules = DBT01,CP01,LT12", "render_variant_limit = 3", "[dbt]", "jinja_render_mode = turbo"].join(
        "\n",
      ),
    );
    const source = [
      "{% raw %}{% if ignored %}select 99{% endif %}{% endraw %}",
      "{% if true %}",
      "select * from {{ ref('first') }}",
      "{% elif false %}",
      "select * from {{ ref('second') }}",
      "{% else %}",
      "select * from {{ ref('third') }}",
      "{% endif %}",
      "{% if condition %}",
      "select {{ var('dynamic') }} from {{ source('raw', 'fourth') }}",
      "{% endif %}",
    ].join("\n");
    await writeFile(path.join(project.root, "turbo.sql"), source);
    const linted = await capture(() => runSqlQualityCommand(args("lint", { positional: ["turbo.sql"], output: "json" }), project));
    assert.equal(linted.value, 1);
    const diagnostics = JSON.parse(linted.logs[0]);
    assert.ok(diagnostics.some((entry) => entry.code === "DBT01"));

    const formatCheck = await capture(() => runSqlQualityCommand(args("format", { positional: ["turbo.sql"], check: true }), project));
    assert.equal(formatCheck.value, 1);
    assert.match(formatCheck.logs.join("\n"), /turbo.sql needs formatting/);
    await runSqlQualityCommand(args("format", { positional: ["turbo.sql"] }), project);
    assert.match(await readFile(path.join(project.root, "turbo.sql"), "utf8"), /\{\{ var\('dynamic'\) \}\}/);
  });
});

test("maps symbolic lint results to inactive and nested template branches", async () => {
  await withProject(async ({ root }) => {
    await writeFile(path.join(root, "dbt_project.yml"), "name: quality\nversion: '1.0'\nconfig-version: 2\n");
    await mkdir(path.join(root, "models"));
    const file = path.join(root, "models", "branches.sql");
    await writeFile(
      file,
      [
        "{% if var('active', false) %}",
        "select 1 as active_value",
        "{% elif var('other', false) %}",
        "select 2 as other_value",
        "{% else %}",
        "SELECT 3 AS default_value",
        "{% endif %}",
        "{% if true %}",
        "{% if var('nested', false) %}select 4 as nested_value{% else %}SELECT 5 AS fallback{% endif %}",
        "{% endif %}",
      ].join("\n"),
    );
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    discovered.nodes[0].originalFilePath = file;
    for (const mode of ["rendered", "symbolic"]) {
      await writeFile(
        path.join(root, ".sqlfluff"),
        `[sqlfluff]\ntemplater = dbt\ndialect = postgres\nrules = CP01\nrender_variant_limit = 6\n[dbt]\njinja_render_mode = ${mode}\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = upper\n`,
      );
      const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], output: "json" }), project, discovered));
      const diagnostics = JSON.parse(result.logs[0]);
      if (mode === "rendered") assert.equal(diagnostics.length, 0);
      else {
        assert.ok(diagnostics.some((entry) => entry.line === 2));
        assert.ok(diagnostics.some((entry) => entry.line === 4));
        assert.ok(diagnostics.some((entry) => entry.line === 9));
      }
    }
  });
});

test("maps lint diagnostics from a macro and its calling model to their source files", async () => {
  await withProject(async ({ root }) => {
    await writeFile(path.join(root, "dbt_project.yml"), "name: quality\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(
      path.join(root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = postgres\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = upper\n",
    );
    await mkdir(path.join(root, "models"));
    await mkdir(path.join(root, "macros"));
    const model = path.join(root, "models", "orders.sql");
    await writeFile(model, "{{ select_order() }}\nfrom orders\n");
    await writeFile(path.join(root, "macros", "select_order.sql"), "{% macro select_order() %}\nselect 1 as id\n{% endmacro %}");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const result = await capture(() =>
      runSqlQualityCommand(args("lint", { positional: [model], rules: "CP01", output: "json", jinjaRenderMode: "rendered" }), project, discovered),
    );
    const diagnostics = JSON.parse(result.logs[0]);
    assert.ok(diagnostics.some(({ file, line, code }) => file === "macros/select_order.sql" && line === 2 && code === "CP01"));
    assert.ok(diagnostics.some(({ file, line, code }) => file === "models/orders.sql" && line === 2 && code === "CP01"));
  });
});

test("keeps template log and print output out of lint diagnostics", async () => {
  await withProject(async ({ root }) => {
    await writeFile(path.join(root, "dbt_project.yml"), "name: quality\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = upper\n");
    await mkdir(path.join(root, "models"));
    const file = path.join(root, "models", "logged.sql");
    await writeFile(file, "{{ log('message', info=true) }}{{ print('message') }}select 1 as id\n");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    for (const mode of ["symbolic", "rendered"]) {
      const result = await capture(() =>
        runSqlQualityCommand(args("lint", { positional: [file], rules: "CP01", output: "json", jinjaRenderMode: mode }), project, discovered),
      );
      assert.equal(result.logs.length, 1, mode);
      assert.ok(
        JSON.parse(result.logs[0]).some((entry) => entry.code === "CP01"),
        mode,
      );
    }
  });
});

test("renders discovered models relative to the project root during linting", async () => {
  await withProject(async ({ root }) => {
    await writeFile(path.join(root, "dbt_project.yml"), "name: quality\nversion: '1.0'\nconfig-version: 2\nvars: {keyword: select}\n");
    await writeFile(path.join(root, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = upper\n");
    await mkdir(path.join(root, "models"));
    const file = path.join(root, "models", "templated.sql");
    await writeFile(file, "{{ var('keyword') }} 1 as id\n");
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const result = await capture(() =>
      runSqlQualityCommand(args("lint", { positional: [file], rules: "CP01", output: "json", jinjaRenderMode: "rendered" }), project, discovered),
    );
    assert.ok(JSON.parse(result.logs[0]).some((entry) => entry.code === "CP01"));
    await writeFile(file, "select {{ var('missing') }} as id\n");
    await assert.rejects(
      runSqlQualityCommand(args("lint", { positional: [file], rules: "CP01", output: "json", jinjaRenderMode: "rendered" }), project, discovered),
      { code: "TEMPLATE_RENDER_ERROR" },
    );
  });
});

test("ignores SQL rule patterns in comments, quoted values and nested join expressions", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "queries.sql");
    const source = [
      "-- from raw.fake where lower(name) = 'x'",
      "/* join raw.fake on a = b or c = d */",
      "select 'where lower(name) = ''x''' as message, `raw.fake` as label",
      "from orders o join customers c on o.id = c.id and (c.a = 1 or c.b = 2)",
      "join regions r on r.id = c.region_id or r.id = o.region_id",
      "where lower(name) = 'x' and name like '%suffix'",
      "and status like 'paid%'",
      "-- where name like '%ignored'",
    ].join("\n");
    await writeFile(file, source);
    const linted = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "DBT02,DBT03,DBT04,DBT05", output: "json" }), project));
    const diagnostics = JSON.parse(linted.logs[0]);
    assert.deepEqual(
      diagnostics.map(({ code, line }) => [code, line]),
      [
        ["DBT02", 5],
        ["DBT03", 6],
        ["DBT04", 6],
      ],
    );
    await writeFile(file, "select * from raw.orders -- from raw.other\njoin sales.customers c on true");
    const references = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "DBT05", output: "json" }), project));
    assert.deepEqual(
      JSON.parse(references.logs[0]).map(({ code, line }) => [code, line]),
      [
        ["DBT05", 1],
        ["DBT05", 2],
      ],
    );
  });
});

test("reports relation references outside CTEs while ignoring comments and SQL strings", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    await writeFile(
      file,
      [
        "-- {{ ref('commented') }}",
        "{# {{ source('ignored', 'table') }} #}",
        "select '{{ ref(''literal'') }}' as text /* {{ ref('ignored') }} */",
        "with base as (select * from {{ ref('inside') }})",
        "select * from {{ source('outside', 'table') }}",
      ].join("\n"),
    );
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "DBT01", output: "json" }), project));
    assert.deepEqual(
      JSON.parse(result.logs[0]).map(({ code, line }) => [code, line]),
      [["DBT01", 5]],
    );
  });
});

test("recognizes quoted and recursive CTEs with column lists at the top level", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    await writeFile(path.join(project.root, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\ndialect = postgres\n");
    await writeFile(
      file,
      [
        'WITH RECURSIVE "first (cte)" (id) AS (SELECT id FROM {{ ref("first") }}),',
        '  "second""cte" AS NOT MATERIALIZED (SELECT * FROM {{ source("raw", "second") }})',
        "SELECT * FROM {{ ref('outside') }}",
        "WHERE EXISTS (WITH nested AS (SELECT * FROM {{ ref('nested') }}) SELECT * FROM nested)",
        "-- WITH fake AS (SELECT * FROM {{ ref('comment') }})",
      ].join("\n"),
    );
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "DBT01", output: "json" }), project));
    assert.deepEqual(
      JSON.parse(result.logs[0]).map(({ code, line }) => [code, line]),
      [
        ["DBT01", 3],
        ["DBT01", 4],
      ],
    );
  });
});

test("handles materialized and dialect-quoted CTE names", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    for (const [dialect, name, materialization] of [
      ["postgres", "base", "MATERIALIZED"],
      ["postgres", "[base]", ""],
      ["bigquery", "`base`", ""],
    ]) {
      await writeFile(path.join(project.root, ".sqlfluff"), `[sqlfluff]\ntemplater = dbt\ndialect = ${dialect}\n`);
      await writeFile(file, [`WITH ${name} AS ${materialization} (SELECT * FROM {{ ref('inside') }})`, "SELECT * FROM {{ ref('outside') }}"].join("\n"));
      const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "DBT01", output: "json" }), project));
      assert.deepEqual(
        JSON.parse(result.logs[0]).map(({ code, line }) => [code, line]),
        [["DBT01", 2]],
        dialect,
      );
    }
  });
});

test("recognizes non-CTE WITH clauses when checking dbt references", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    for (const [dialect, source] of [
      ["postgres", "SELECT * FROM generate_series(1, 3) WITH ORDINALITY AS g(value, position) JOIN {{ ref('outside') }} ON true"],
      ["bigquery", "SELECT * FROM UNNEST([1, 2]) AS item WITH OFFSET AS position JOIN {{ ref('outside') }} ON true"],
      ["postgres", "SELECT * FROM {{ ref('outside') }} ORDER BY id FETCH FIRST 2 ROWS WITH TIES"],
    ]) {
      await writeFile(path.join(project.root, ".sqlfluff"), `[sqlfluff]\ntemplater = dbt\ndialect = ${dialect}\n`);
      await writeFile(file, source);
      const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "DBT01", output: "json" }), project));
      assert.equal(result.value, 1);
      assert.deepEqual(
        JSON.parse(result.logs[0]).map(({ code, column }) => [code, column]),
        [["DBT01", source.indexOf("{{ ref") + 1]],
        dialect,
      );
    }
  });
});

test("validates layout overrides and explicit SQL style paths", async () => {
  await withProject(async (project) => {
    await writeFile(path.join(project.root, "query.sql"), "select a, b from t\n");
    for (const layout of [
      ["indent"],
      ["=2"],
      ["indent=0"],
      ["indent=17"],
      ["indent=1.5"],
      ["commas=middle"],
      ["line-length=19"],
      ["line-length=1001"],
      ["unknown=value"],
    ]) {
      await assert.rejects(runSqlQualityCommand(args("format", { layout }), project), { code: "CLI_USAGE" }, layout.join(","));
    }
    await assert.rejects(runSqlQualityCommand(args("format", { configPath: "missing.sqlfluff" }), project), { code: "SQL_STYLE_CONFIG_INVALID" });
    await writeFile(path.join(project.root, "custom.sqlfluff"), "[sqlfluff]\ntemplater = dbt\n[sqlfluff:indentation]\nindent_unit = tab\n");
    const result = await capture(() =>
      runSqlQualityCommand(args("format", { configPath: "custom.sqlfluff", layout: ["indent=2", "commas=trailing", "line-length=80"] }), project),
    );
    assert.equal(result.value, 0);
  });
});

test("checks indentation and line lengths without treating SQL strings as code", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    await writeFile(file, "SELECT\n          id,\n  status\nFROM orders\nWHERE status = 'a long string with select and from';\n");
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = postgres\nmax_line_length = 25\n[sqlfluff:indentation]\ntab_space_size = 4\n",
    );
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "LT02,LT05", output: "json" }), project));
    const diagnostics = JSON.parse(result.logs[0]);
    assert.ok(diagnostics.some(({ code }) => code === "LT02"));
    assert.ok(diagnostics.some(({ code }) => code === "LT05"));
    assert.ok(diagnostics.some(({ code, line }) => code === "LT05" && line === 5));
  });
});

test("uses lexical type checks for generic SQL", async () => {
  await withProject(async (project) => {
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = sql\n[sqlfluff:rules:capitalisation.types]\nextended_capitalisation_policy = upper\n",
    );
    await writeFile(path.join(project.root, "query.sql"), "select cast(id as varchar), cast(items as array<int>) from orders\n");
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: ["query.sql"], rules: "CP05", output: "json" }), project));
    const diagnostics = JSON.parse(result.logs[0]);
    assert.equal(result.value, 1);
    assert.ok(diagnostics.some((entry) => entry.code === "CP05" && entry.column === 19));
    await writeFile(path.join(project.root, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\ndialect = custom_warehouse\n");
    await assert.rejects(runSqlQualityCommand(args("format", { positional: ["query.sql"] }), project), { code: "SQL_DIALECT_UNSUPPORTED" });
  });
});

test("classifies generic SQL aliases while ignoring comments, literals, and casts", async () => {
  await withProject(async (project) => {
    const source = [
      "SELECT CAST(id AS INTEGER) AS CustomerId, 'AS Hidden' AS Label",
      "FROM sales.orders OrderAlias JOIN customers AS CustomerAlias ON 1 = 1",
      "-- AS CommentAlias FROM ignored TableAlias",
    ].join("\n");
    await writeFile(path.join(project.root, "query.sql"), source);
    for (const [policy, expected] of [
      ["column_aliases", ["CustomerId", "Label"]],
      ["table_aliases", ["OrderAlias", "CustomerAlias"]],
      ["aliases", ["CustomerId", "Label", "OrderAlias", "CustomerAlias"]],
    ]) {
      await writeFile(
        path.join(project.root, ".sqlfluff"),
        `[sqlfluff]\ntemplater = dbt\ndialect = sql\n[sqlfluff:rules:capitalisation.identifiers]\nextended_capitalisation_policy = lower\nunquoted_identifiers_policy = ${policy}\n`,
      );
      const result = await capture(() => runSqlQualityCommand(args("lint", { positional: ["query.sql"], rules: "CP02", output: "json" }), project));
      const diagnostics = JSON.parse(result.logs[0]);
      const lines = source.split("\n");
      assert.deepEqual(
        diagnostics.map((entry) => lines[entry.line - 1].slice(entry.column - 1).match(/^\w+/)?.[0]),
        expected,
        policy,
      );
    }
  });
});

test("matches recursive and single character ignore patterns", async () => {
  await withProject(async (project) => {
    for (const directory of ["models", "models/nested", "archive"]) await mkdir(path.join(project.root, directory), { recursive: true });
    for (const file of ["skip1.sql", "models/skip2.sql", "models/nested/skip3.sql", "models/keep.sql", "archive/old.sql"])
      await writeFile(path.join(project.root, file), "select  1");
    await writeFile(path.join(project.root, ".sqlfluffignore"), "# generated files\n**/skip?.sql\narchive/**\n");
    const result = await capture(() => runSqlQualityCommand(args("format", { check: true }), project));
    assert.deepEqual(result.logs, ["models/keep.sql needs formatting"]);
    assert.equal(result.value, 1);
    assert.equal(await readFile(path.join(project.root, "archive/old.sql"), "utf8"), "select  1");
  });
});

test("warns about unsupported templaters and requires Git for changed files", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(String(message)));
  await withProject(async (project) => {
    await writeFile(path.join(project.root, ".sqlfluff"), "[sqlfluff]\ntemplater = jinja\n");
    await assert.rejects(runSqlQualityCommand(args("lint", { changed: true }), project), { code: "GIT_REQUIRED" });
    assert.ok(warnings.some((warning) => warning.includes("templater 'jinja'") && warning.includes("dbt")));
  });
});

test("honors spelling aliases and ignore patterns for capitalization rules", async () => {
  await withProject(async (project) => {
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      [
        "[sqlfluff]",
        "templater = dbt",
        "dialect = sql",
        "[sqlfluff:rules:capitalization.keywords]",
        "capitalization_policy = upper",
        "ignore_words = select",
        "[sqlfluff:rules:capitalization.functions]",
        "extended_capitalization_policy = upper",
        "ignore_words_regex = ^lower$",
        "[sqlfluff:rules:capitalization.literals]",
        "capitalization_policy = upper",
        "ignore_words_regex = ^true$",
        "[sqlfluff:rules:capitalization.types]",
        "extended_capitalization_policy = upper",
        "ignore_words_regex = ^varchar$",
      ].join("\n"),
    );
    const source = "select lower(id), count(id), true, false, cast(id as varchar), cast(id as integer) from orders\n";
    await writeFile(path.join(project.root, "query.sql"), source);
    const result = await capture(() =>
      runSqlQualityCommand(args("lint", { positional: ["query.sql"], rules: "CP01,CP03,CP04,CP05", output: "json" }), project),
    );
    const diagnostics = JSON.parse(result.logs[0]);
    const columns = (code) => diagnostics.filter((entry) => entry.code === code).map((entry) => entry.column);
    assert.ok(!columns("CP01").includes(1));
    assert.deepEqual(columns("CP03"), [source.indexOf("count") + 1]);
    assert.deepEqual(columns("CP04"), [source.indexOf("false") + 1]);
    assert.deepEqual(columns("CP05"), [source.indexOf("integer") + 1]);
  });
});

test("checks nested types and quoted identifiers in generic SQL", async () => {
  await withProject(async (project) => {
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = sql\n[sqlfluff:rules:capitalisation.types]\nextended_capitalisation_policy = upper\n",
    );
    const source = "select array<integer>, map<varchar, bigint>, 'decimal', \"integer\" from orders\n";
    await writeFile(path.join(project.root, "query.sql"), source);
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: ["query.sql"], rules: "CP05", output: "json" }), project));
    const diagnostics = JSON.parse(result.logs[0]);
    assert.deepEqual(
      diagnostics.map((entry) => entry.column),
      [source.indexOf("integer") + 1, source.indexOf("varchar") + 1, source.indexOf("bigint") + 1],
    );
  });
});

test("preserves quoted identifiers when fixing capitalization", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    for (const [dialect, quote] of [
      ["postgres", '"'],
      ["bigquery", "`"],
    ]) {
      await writeFile(
        path.join(project.root, ".sqlfluff"),
        `[sqlfluff]\ntemplater = dbt\ndialect = ${dialect}\n[sqlfluff:rules:capitalisation.identifiers]\nextended_capitalisation_policy = upper\n`,
      );
      await writeFile(file, `select ${quote}MixedCase${quote}, unquotedName from ${quote}TableName${quote}\n`);
      const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP02", output: "json" }), project));
      assert.equal(JSON.parse(result.logs[0]).length, 1, dialect);
      await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP02", fix: true }), project));
      const fixed = await readFile(file, "utf8");
      assert.ok(fixed.includes(`${quote}MixedCase${quote}`), dialect);
      assert.ok(fixed.includes(`${quote}TableName${quote}`), dialect);
      assert.match(fixed, /UNQUOTEDNAME/, dialect);
    }
  });
});

test("capitalizes identifiers inside BigQuery arrays while preserving quoted names", async () => {
  await withProject(async (project) => {
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = bigquery\n[sqlfluff:rules:capitalisation.identifiers]\nextended_capitalisation_policy = upper\n",
    );
    const file = path.join(project.root, "query.sql");
    const source = "select [MixedCase], [OtherName, ThirdName], `KeepCase` from orders\n";
    await writeFile(file, source);
    const lint = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP02", output: "json" }), project));
    const diagnostics = JSON.parse(lint.logs[0]);
    assert.deepEqual(
      diagnostics.map(({ column }) => source.slice(column - 1).match(/^\w+/)?.[0]),
      ["MixedCase", "OtherName", "ThirdName", "orders"],
    );
    await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP02", fix: true }), project));
    const fixed = await readFile(file, "utf8");
    for (const name of ["MIXEDCASE", "OTHERNAME", "THIRDNAME", "ORDERS", "`KeepCase`"]) assert.ok(fixed.includes(name), name);
  });
});

test("applies capitalization settings from current and legacy SQLFluff sections", async () => {
  await withProject(async (project) => {
    const source = "select lower(name), true, cast(id as varchar) from orders\n";
    const sections = [
      ["capitalisation.keywords", "capitalisation.literals", "capitalisation.functions", "capitalisation.types"],
      ["capitalization.keywords", "capitalization.literals", "capitalization.functions", "capitalization.types"],
      ["l010", "l040", "l030", "l063"],
    ];
    for (const [index, names] of sections.entries()) {
      const policy = index === 1 ? "capitalization_policy" : "capitalisation_policy";
      const config = ["[sqlfluff]", "templater = dbt", "dialect = sql"];
      for (const [sectionIndex, name] of names.entries()) {
        config.push(`[sqlfluff:rules:${name}]`, `${sectionIndex > 1 ? "extended_" : ""}${policy} = upper`);
      }
      await writeFile(path.join(project.root, ".sqlfluff"), config.join("\n"));
      await writeFile(path.join(project.root, "query.sql"), source);
      const result = await capture(() =>
        runSqlQualityCommand(args("lint", { positional: ["query.sql"], rules: "CP01,CP03,CP04,CP05", output: "json" }), project),
      );
      const diagnostics = JSON.parse(result.logs[0]);
      for (const code of ["CP01", "CP03", "CP04", "CP05"])
        assert.ok(
          diagnostics.some((entry) => entry.code === code),
          `${names}: ${code}`,
        );
      await capture(() => runSqlQualityCommand(args("lint", { positional: ["query.sql"], rules: "CP01,CP03,CP04,CP05", fix: true }), project));
      const fixed = await readFile(path.join(project.root, "query.sql"), "utf8");
      assert.match(fixed, /SELECT/);
      assert.match(fixed, /LOWER\(/);
      assert.match(fixed, /TRUE/);
      assert.match(fixed, /VARCHAR/);
    }
  });
});

test("validates SQL quality flags before reading project files", async () => {
  await withProject(async (project) => {
    for (const [command, flags] of [
      ["run", {}],
      ["lint", { select: ["orders"] }],
      ["format", { exclude: ["orders"] }],
      ["lint", { resourceType: "model" }],
      ["format", { excludeResourceType: "test" }],
      ["lint", { inline: "select 1" }],
      ["lint", { layout: ["indent=2"] }],
      ["format", { rules: "CP01" }],
      ["format", { excludeRules: "CP01" }],
      ["format", { changed: true }],
      ["format", { fix: true }],
      ["lint", { check: true }],
      ["format", { output: "json" }],
      ["lint", { output: "xml" }],
    ]) {
      await assert.rejects(runSqlQualityCommand(args(command, flags), project), { code: "CLI_USAGE" }, JSON.stringify([command, flags]));
    }
  });
});

test("formats supported dialect aliases while preserving template expressions", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    const source = "select  id, status from {{ ref('orders') }} where status = 'open'\n";
    for (const dialect of [
      "postgres",
      "postgresql",
      "databricks",
      "spark3",
      "starburst",
      "athena",
      "bigquery",
      "duckdb",
      "redshift",
      "snowflake",
      "spark",
      "trino",
      "sql",
    ]) {
      await writeFile(path.join(project.root, ".sqlfluff"), `[sqlfluff]\ntemplater = dbt\ndialect = ${dialect}\n`);
      await writeFile(file, source);
      const result = await capture(() => runSqlQualityCommand(args("format", { positional: ["query.sql"] }), project));
      assert.equal(result.value, 0, dialect);
      const formatted = await readFile(file, "utf8");
      assert.ok(formatted.includes("{{ ref('orders') }}"), dialect);
      const checked = await capture(() => runSqlQualityCommand(args("format", { positional: ["query.sql"], check: true }), project));
      assert.equal(checked.value, 0, dialect);
    }
  });
});

test("keeps malformed SQL intact when formatting fails", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "broken.sql");
    for (const source of ["select (", "select 'unterminated", "select )"]) {
      await writeFile(file, source);
      for (const command of ["format", "lint"]) {
        await assert.rejects(runSqlQualityCommand(args(command, { positional: ["broken.sql"] }), project), (error) => {
          return error.code === "SQL_FORMAT_ERROR" && error.cause instanceof Error && error.message.includes("Could not format SQL");
        });
        assert.equal(await readFile(file, "utf8"), source);
      }
    }
  });
});

test("formats multiline select lists with leading commas from config and overrides", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    const source = "select first_column, second_column, third_column from orders where status = 'open'\n";
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = postgres\nmax_line_length = 24\n[sqlfluff:layout:type:comma]\nline_position = leading\n",
    );
    for (const [layout, leading] of [
      [undefined, true],
      [["commas=trailing"], false],
      [["commas=leading"], true],
    ]) {
      await writeFile(file, source);
      await capture(() => runSqlQualityCommand(args("format", { positional: [file], layout }), project));
      const formatted = await readFile(file, "utf8");
      assert.equal(/^\s*, /m.test(formatted), leading, formatted);
      assert.equal(/,\s*$/m.test(formatted), !leading, formatted);
      const check = await capture(() => runSqlQualityCommand(args("format", { positional: [file], layout, check: true }), project));
      assert.equal(check.value, 0, formatted);
    }
  });
});

test("falls back to safe layout defaults and legacy function capitalization", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      [
        "[sqlfluff]",
        "templater = dbt",
        "max_line_length = invalid",
        "[sqlfluff:indentation]",
        "tab_space_size = 0",
        "[sqlfluff:rules:capitalisation.functions]",
        "capitalisation_policy = upper",
      ].join("\n"),
    );
    const source = "select lower(id) from orders\n";
    await writeFile(file, source);
    const linted = await capture(() => runSqlQualityCommand(args("lint", { positional: ["query.sql"], rules: "CP03", output: "json" }), project));
    assert.equal(linted.value, 1);
    assert.equal(
      JSON.parse(linted.logs[0]).some((entry) => entry.code === "CP03"),
      true,
    );
    const formatted = await capture(() => runSqlQualityCommand(args("format", { positional: ["query.sql"] }), project));
    assert.equal(formatted.value, 0);
    assert.match(await readFile(file, "utf8"), /select\n/);
  });
});

test("resolves literal and conditional branches in turbo lint mode", async () => {
  await withProject(async (project) => {
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = postgres\nrender_variant_limit = 4\n[dbt]\njinja_render_mode = turbo\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = upper\n",
    );
    const file = path.join(project.root, "branches.sql");
    await writeFile(
      file,
      [
        "{# {% if false %}ignored{% endif %} #}",
        "{% if false %}select 1{% elif not false %}SELECT 2{% else %}select 3{% endif %}",
        "{% if 0 %}select 4{% endif %}",
        "{% if unknown %}select 5{% elif other %}select 6{% else %}SELECT 7{% endif %}",
        "{% if not true %}select 8{% else %}SELECT 9{% endif %}",
        "{% raw %}{% if false %}ignored{% endif %}{% endraw %}",
      ].join("\n"),
    );
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP01", output: "json" }), project));
    const diagnostics = JSON.parse(result.logs[0]);
    assert.ok(diagnostics.every((entry) => entry.code === "CP01"));
    assert.ok(diagnostics.length > 0);
  });
});

test("limits turbo variants and respects keyword ignore patterns", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    await writeFile(file, "{% if first %}SELECT 1{% elif second %}select 2{% else %}select 3{% endif %}");
    for (const [limit, expectedColumns] of [
      [1, []],
      [2, [40]],
      [3, [40, 58]],
    ]) {
      await writeFile(
        path.join(project.root, ".sqlfluff"),
        `[sqlfluff]\ntemplater=dbt\ndialect=postgres\nrender_variant_limit=${limit}\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy=upper\n`,
      );
      const result = await capture(() =>
        runSqlQualityCommand(args("lint", { positional: [file], rules: "CP01", output: "json", jinjaRenderMode: "turbo" }), project),
      );
      assert.deepEqual(
        JSON.parse(result.logs[0]).map((entry) => entry.column),
        expectedColumns,
      );
    }
    await writeFile(file, "select id from orders");
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater=dbt\ndialect=postgres\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy=upper\nignore_words_regex=^select$\n",
    );
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP01", output: "json" }), project));
    assert.deepEqual(
      JSON.parse(result.logs[0]).map((entry) => entry.column),
      [11],
    );
  });
});

test("applies ignore rules in order and keeps generated directories excluded", async () => {
  await withProject(async (project) => {
    for (const directory of ["models", "models/nested", "target"]) await mkdir(path.join(project.root, directory), { recursive: true });
    for (const file of ["models/skip1.sql", "models/skip2.sql", "models/nested/skip3.sql", "models/keep.sql", "target/skip4.sql"]) {
      await writeFile(path.join(project.root, file), "select  1");
    }
    await writeFile(
      path.join(project.root, ".sqlfluffignore"),
      "# Generated queries\n**/skip*.sql\n!models/skip?.sql\nmodels/skip2.sql\n!target/skip4.sql\n!\n",
    );
    const result = await capture(() => runSqlQualityCommand(args("format", { check: true }), project));
    assert.deepEqual(result.logs, ["models/keep.sql needs formatting", "models/skip1.sql needs formatting"]);
    assert.equal(result.value, 1);

    await rm(path.join(project.root, ".sqlfluffignore"));
    await mkdir(path.join(project.root, ".sqlfluffignore"));
    await assert.rejects(runSqlQualityCommand(args("format", { check: true }), project));
  });
});

test("checks types in nested casts and table definitions without changing literals", async () => {
  await withProject(async (project) => {
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = sql\n[sqlfluff:rules:capitalisation.types]\nextended_capitalisation_policy = upper\n",
    );
    const source = [
      "create table orders (id integer, amount decimal(8, 2), name varchar(20));",
      "select cast(coalesce(id, 0) as bigint), cast(id as smallint), 'integer', \"varchar\" from orders;",
    ].join("\n");
    const file = path.join(project.root, "query.sql");
    await writeFile(file, source);
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP05", output: "json" }), project));
    const diagnostics = JSON.parse(result.logs[0]);
    assert.deepEqual(
      diagnostics.map(
        ({ line, column }) =>
          source
            .split("\n")
            [line - 1].slice(column - 1)
            .match(/^\w+/)?.[0],
      ),
      ["integer", "decimal", "varchar", "bigint", "smallint"],
    );
    await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP05", fix: true }), project));
    const fixed = await readFile(file, "utf8");
    assert.match(fixed, /INTEGER, amount DECIMAL\(8, 2\), name VARCHAR\(20\)/);
    assert.match(fixed, /as BIGINT\),\s*cast\(id as SMALLINT\),\s*'integer',\s*"varchar"/);
  });
});

test("keeps linting when the indentation parser cannot analyze a dialect expression", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    await writeFile(path.join(project.root, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\ndialect = bigquery\n");
    await writeFile(file, "select cast(x as array<struct<a int64, b string>>) from t");
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "LT02,LT12", output: "json" }), project));
    assert.equal(result.value, 1);
    assert.deepEqual(
      JSON.parse(result.logs[0]).map(({ code }) => code),
      ["LT12"],
    );
  });
});

test("reports mixed keyword capitalization under the consistent policy", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = sql\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = consistent\n",
    );
    await writeFile(file, "select CASE WHEN x=1 THEN 'a' ELSE 'b' END as result from test\n");
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP01", output: "json" }), project));
    assert.equal(result.value, 1);
    assert.ok(JSON.parse(result.logs[0]).every(({ code, message }) => code === "CP01" && message.includes("consistent")));
    assert.ok(JSON.parse(result.logs[0]).length > 0);
  });
});

test("checks indentation for recursive CTEs in the generic SQL dialect", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    await writeFile(path.join(project.root, ".sqlfluff"), "[sqlfluff]\ntemplater = dbt\ndialect = sql\n");
    await writeFile(file, "WITH RECURSIVE a AS (SELECT 1) SELECT * FROM {{ ref('outside') }}\n");
    const result = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "LT02", output: "json" }), project));
    assert.equal(result.value, 0);
    assert.deepEqual(JSON.parse(result.logs[0]), []);
  });
});

test("capitalizes keywords using explicit and inferred casing policies", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    for (const [policy, source, select, from] of [
      ["capitalise", "select id from orders\n", "Select", "From"],
      ["consistent", "Select id from orders\n", "Select", "From"],
      ["consistent", "select id FROM orders\n", "select", "from"],
      ["consistent", "SELECT id from orders\n", "SELECT", "FROM"],
      ["consistent", "sElEcT id fRoM orders\n", "SELECT", "FROM"],
    ]) {
      await writeFile(
        path.join(project.root, ".sqlfluff"),
        "[sqlfluff]\ntemplater = dbt\ndialect = postgres\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = " + policy + "\n",
      );
      await writeFile(file, source);
      if (policy === "capitalise") {
        const linted = await capture(() => runSqlQualityCommand(args("lint", { positional: ["query.sql"], rules: "CP01", output: "json" }), project));
        assert.equal(linted.value, 1);
        const diagnostics = JSON.parse(linted.logs[0]);
        assert.ok(diagnostics.length > 0);
        assert.ok(diagnostics.every(({ code, message }) => code === "CP01" && message === "SQL keywords must be capitalised."));
      }
      const result = await capture(() => runSqlQualityCommand(args("lint", { positional: ["query.sql"], rules: "CP01", output: "json", fix: true }), project));
      assert.equal(result.value, 0);
      const fixed = await readFile(file, "utf8");
      assert.match(fixed, new RegExp("\\b" + select + "\\b"));
      assert.match(fixed, new RegExp("\\b" + from + "\\b"));
    }
  });
});

test("formats whitespace-only SQL as an empty file", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "empty.sql");
    await writeFile(file, " \t\n  \n");
    const check = await capture(() => runSqlQualityCommand(args("format", { positional: [file], check: true }), project));
    assert.equal(check.value, 1);
    assert.equal(await readFile(file, "utf8"), " \t\n  \n");
    const formatted = await capture(() => runSqlQualityCommand(args("format", { positional: [file] }), project));
    assert.equal(formatted.value, 0);
    assert.equal(await readFile(file, "utf8"), "");
    const recheck = await capture(() => runSqlQualityCommand(args("format", { positional: [file], check: true }), project));
    assert.equal(recheck.value, 0);
  });
});

test("honors type ignore patterns in parsed SQL", async () => {
  await withProject(async (project) => {
    const file = path.join(project.root, "query.sql");
    const source = 'select cast(id as integer), cast(id as varchar(8)), cast(id as bigint), cast(id as "custom_type") from orders\n';
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      "[sqlfluff]\ntemplater = dbt\ndialect = postgres\n[sqlfluff:rules:capitalisation.types]\nextended_capitalisation_policy = upper\nignore_words = integer\nignore_words_regex = ^varchar$\n",
    );
    await writeFile(file, source);
    const lint = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP05", output: "json" }), project));
    assert.deepEqual(
      JSON.parse(lint.logs[0]).map(({ column }) => source.slice(column - 1).match(/^\w+/)?.[0]),
      ["bigint"],
    );
    const fixed = await capture(() => runSqlQualityCommand(args("lint", { positional: [file], rules: "CP05", fix: true }), project));
    assert.equal(fixed.value, 0);
    const output = await readFile(file, "utf8");
    assert.match(output, /as integer/);
    assert.match(output, /as varchar\(8\)/);
    assert.match(output, /as BIGINT/);
    assert.match(output, /as "custom_type"/);
  });
});

test("excludes lint rules by legacy names and lets command options override the configuration", async () => {
  await withProject(async (project) => {
    await writeFile(
      path.join(project.root, ".sqlfluff"),
      [
        "[sqlfluff]",
        "templater = dbt",
        "dialect = postgres",
        "rules = CP01,CP05,LT12",
        "exclude_rules = L010,L063",
        "[sqlfluff:rules:capitalisation.keywords]",
        "capitalisation_policy = upper",
        "[sqlfluff:rules:capitalisation.types]",
        "extended_capitalisation_policy = upper",
      ].join("\n"),
    );
    await writeFile(path.join(project.root, "query.sql"), "select cast(id as integer) from orders");
    for (const [excludeRules, expected] of [
      [undefined, ["LT12"]],
      ["L009", ["CP01", "CP05"]],
    ]) {
      const result = await capture(() =>
        runSqlQualityCommand(args("lint", { positional: ["query.sql"], output: "json", ...(excludeRules ? { excludeRules } : {}) }), project),
      );
      assert.deepEqual([...new Set(JSON.parse(result.logs[0]).map(({ code }) => code))].sort(), expected);
    }
  });
});
