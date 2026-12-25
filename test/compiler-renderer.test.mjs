import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { injectEphemeralCtes, runArtifactPath } from "../dist/compiler/compiler.js";
import { ProjectYamlRenderer, TemplateRenderer } from "../dist/compiler/renderer.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

async function createProject(modelSql, macroSource) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-renderer-test-"));
  try {
    await mkdir(path.join(root, "models"), { recursive: true });
    if (macroSource) await mkdir(path.join(root, "macros"), { recursive: true });
    await writeFile(path.join(root, "dbt_project.yml"), ["name: renderer_fixture", "version: '1.0.0'", "config-version: 2"].join("\n"));
    await writeFile(path.join(root, "models", "answer.sql"), modelSql);
    if (macroSource) await writeFile(path.join(root, "macros", "math.sql"), macroSource);
    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    return { root, discovered };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

test("renders model Jinja with project variables", async () => {
  const { root, discovered } = await createProject("select {{ var('answer') }} as answer\n");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const renderer = new TemplateRenderer({ discovered, variables: { answer: 42 }, execute: false });
    assert.equal(renderer.render(model).sql.trim(), "select 42 as answer");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports the model path once for Jinja syntax errors", async () => {
  const { root, discovered } = await createProject("select 1 as answer\n");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const renderer = new TemplateRenderer({ discovered, execute: false });
    assert.throws(
      () => renderer.render(model, "{{ broken"),
      (error) => {
        assert.equal(error.code, "TEMPLATE_RENDER_ERROR");
        assert.match(error.message, /Could not render models\/answer\.sql/);
        assert.doesNotMatch(error.message, /unknown path/i);
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renders project YAML variables and MetricFlow references with a restricted context", async () => {
  const { root, discovered } = await createProject("select 1 as answer\n");
  try {
    const renderer = new ProjectYamlRenderer({
      project: discovered.project,
      resourceProjects: discovered.resourceProjects,
      macroFiles: discovered.macroFiles,
      docs: discovered.docs,
      variables: { answer: 42 },
      targetName: "ci",
      target: { type: "duckdb", schema: "main" },
    });
    const projectFile = path.join(root, "dbt_project.yml");
    assert.equal(renderer.render("{{ target.name }}-{{ var('answer') }}", projectFile, "renderer_fixture").trim(), "ci-42");
    assert.equal(
      renderer.renderSchema("{{ Metric('revenue', group_by=['customer_id']) }}", projectFile, "renderer_fixture").trim(),
      `"{{Metric('revenue', group_by=['customer_id'])}}"`,
    );
    assert.throws(
      () => renderer.render("{{ ref('orders') }}", projectFile, "renderer_fixture"),
      (error) => error.code === "TEMPLATE_RENDER_ERROR" && error.message.includes("ref() is not available in properties.yml or selectors.yml"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("executes run_query results and rerenders the model with adapter rows", async () => {
  const { root, discovered } = await createProject("select 1 as answer\n");
  const adapterQueries = [];
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const adapter = {
      type: "duckdb",
      quote: (identifier) => `"${identifier.replaceAll('"', '""')}"`,
      renderRelation: ({ database, schema, identifier }) =>
        [database, schema, identifier]
          .filter(Boolean)
          .map((part) => `"${part}"`)
          .join("."),
      execute: async (sql) => {
        adapterQueries.push(sql);
        return { columns: ["value"], columnTypes: ["INTEGER"], rows: [[7]], rowCount: 1 };
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    const rendered = await renderer.renderExecuting(model, "{% set result = run_query('select 7 as value') %}\nselect {{ result.rows[0].value }} as answer");

    assert.equal(rendered.sql, "select 7 as answer");
    assert.deepEqual(rendered.runQueries, ["select 7 as value"]);
    assert.deepEqual(adapterQueries, ["select 7 as value"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renders nested project macros into model SQL", async () => {
  const macroSource = ["{% macro twice(value) %}{{ value * 2 }}{% endmacro %}", "{% macro answer() %}{{ twice(21) }}{% endmacro %}"].join("\n");
  const { root, discovered } = await createProject("select {{ answer() }} as answer\n", macroSource);
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const renderer = new TemplateRenderer({ discovered, execute: false });
    assert.equal(renderer.render(model).sql, "select 42 as answer");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renders common Jinja tests and collection filters", async () => {
  const { root, discovered } = await createProject("select 1 as answer\n");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    assert.ok(model, "project discovery should return the SQL model");
    const renderer = new TemplateRenderer({
      discovered,
      variables: {
        values: [1, 2, 3, 4],
        labels: { zulu: 9, alpha: 1 },
      },
      execute: false,
    });
    const rendered = renderer.render(
      model,
      [
        "{% set values = var('values') %}",
        "{% set labels = var('labels') %}",
        "{% if values is sequence and values[1] is even and values[3] is divisibleby(2) and values[3] is divisibleby 4 and none is none and values[1] is in [2, 4] %}",
        "select {{ values | sum }} as total, '{{ values | batch(2) | first | join(',') }}' as first_pair, '{{ labels | dictsort | first | join(':') }}' as first_label",
        "{% else %}",
        "select 'invalid' as result",
        "{% endif %}",
      ].join("\n"),
    );

    assert.match(rendered.sql, /select 10 as total, '1,2' as first_pair, 'alpha:1' as first_label/);
    assert.doesNotMatch(rendered.sql, /invalid/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function ephemeralFixture(compiledCode, language = "sql") {
  const parent = {
    uniqueId: "model.analytics.prep",
    name: "prep",
    alias: "prep",
    config: { materialized: "ephemeral" },
    compiledCode: "select 0 as id",
  };
  const node = {
    language,
    rawCode: "select * from prep",
    compiledCode,
    dependsOn: [parent.uniqueId],
  };
  return { node, discovered: { nodes: [parent] }, parent };
}

test("injects compiled ephemeral SQL as a quoted CTE", () => {
  const { node, discovered, parent } = ephemeralFixture("select * from prep");
  const sql = injectEphemeralCtes(node, discovered, new Map([[parent.uniqueId, "select 1 as id"]]));
  assert.match(sql, /^with "__dbt__cte__prep" as \(\nselect 1 as id\n\) select \* from prep$/);
});

test("inserts ephemeral CTEs after the recursive keyword in an existing WITH clause", () => {
  const { node, discovered } = ephemeralFixture("with recursive sequence as (select 1) select * from sequence");
  const sql = injectEphemeralCtes(node, discovered);
  assert.match(sql, /^with recursive "__dbt__cte__prep" as \(\nselect 0 as id\n\),\s+sequence as/);
});

test("preserves SQL when no ephemeral dependency is available and preserves Python source", () => {
  const { node } = ephemeralFixture("select 1");
  assert.equal(injectEphemeralCtes(node, { nodes: [] }), "select 1");

  const python = ephemeralFixture(undefined, "python").node;
  python.compiledCode = "select 2";
  assert.equal(injectEphemeralCtes(python, { nodes: [] }), "select 2");
});

test("places ephemeral CTEs around SQL comments and quoted tokens", () => {
  const { node, discovered, parent } = ephemeralFixture("");
  const adapter = { quote: (name) => "`" + name + "`" };
  for (const prefix of ["-- comment\n", "# comment\n", "/* outer /* nested */ end */ "]) {
    node.compiledCode = prefix + "select 'with', \"with\", `with`, [with], $$with$$, $tag$with$tag$ from prep";
    const sql = injectEphemeralCtes(node, discovered, undefined, adapter);
    assert.ok(sql.startsWith(prefix + "with `__dbt__cte__prep` as ("));
  }
  node.compiledCode = "/* header */ WITH /* comment */ RECURSIVE seq AS (select 1) select * from seq";
  assert.match(injectEphemeralCtes(node, discovered), /RECURSIVE "__dbt__cte__prep" as/);
  node.compiledCode = "select (select 'with') as value; select 1";
  assert.match(injectEphemeralCtes(node, discovered), /^with "__dbt__cte__prep"/);
  node.compiledCode = "-- only a comment";
  assert.match(injectEphemeralCtes(node, discovered), /^with "__dbt__cte__prep"[\s\S]*-- only a comment$/);
  node.compiledCode = undefined;
  assert.equal(injectEphemeralCtes(node, discovered), node.rawCode);
  delete parent.compiledCode;
  node.compiledCode = "select 1";
  assert.equal(injectEphemeralCtes(node, discovered), "select 1");
});

test("resolves run artifacts only inside the compiled target directory", () => {
  const project = { root: "/project", config: { targetPath: "target" } };
  const node = { uniqueId: "model.project.orders", originalFilePath: "models/orders.sql", buildPath: "target/compiled/project/models/orders.sql" };
  assert.equal(runArtifactPath(project, node), "/project/target/run/project/models/orders.sql");
  for (const buildPath of ["target/compiled/../outside.sql", "/elsewhere/orders.sql", "../orders.sql"]) {
    assert.throws(() => runArtifactPath(project, { ...node, buildPath }), { code: "INVALID_BUILD_PATH" });
  }
  delete node.buildPath;
  Object.assign(node, { resourceType: "snapshot", language: "sql", packageName: "project", path: "history.sql" });
  assert.equal(runArtifactPath(project, node), "/project/target/run/project/snapshots/history.sql");
});

test("keeps quoted SQL and statement boundaries intact when inserting CTEs", () => {
  const { node, discovered } = ephemeralFixture("");
  for (const sql of [
    "select 'with ''quoted''' as value",
    'select "with ""quoted""" as value',
    "select [with]]name] as value",
    "select $tag$with recursive$tag$ as value",
    "select $$with recursive$$ as value",
    "select $parameter as value",
    "select 'unterminated with",
    'select "unterminated with',
    "select [unterminated with",
    "select $tag$unterminated with",
    "select within_value from example",
    "select (select 1) as value; with later as (select 1) select * from later",
  ]) {
    node.compiledCode = sql;
    const result = injectEphemeralCtes(node, discovered);
    assert.ok(result.startsWith('with "__dbt__cte__prep" as ('), sql);
    assert.ok(result.endsWith(sql), sql);
  }
  node.compiledCode = "-- leading\r\nwith /* nested /* inner */ outer */ recursive x as (select 1) select * from x";
  assert.match(injectEphemeralCtes(node, discovered), /recursive "__dbt__cte__prep" as/);
});

test("counts unmatched SQL delimiters toward grouping limits", () => {
  const { node, discovered } = ephemeralFixture("");
  const limits = { MAX_GROUPING_DEPTH: 4, MAX_GROUPING_TOKENS: 0 };
  for (const sql of [")", "]", "END"]) {
    node.compiledCode = sql;
    assert.throws(() => injectEphemeralCtes(node, discovered, undefined, undefined, limits), { code: "SQLPARSE_LIMIT_EXCEEDED" }, sql);
  }
  node.compiledCode = "   ";
  assert.match(injectEphemeralCtes(node, discovered, undefined, undefined, limits), /__dbt__cte__prep/);
});

test("applies grouping limits with adapter aliases and a fallback dialect", () => {
  const { node, discovered } = ephemeralFixture("");
  const limits = { MAX_GROUPING_DEPTH: 2, MAX_GROUPING_TOKENS: null };
  for (const adapter of [undefined, "starburst", "lakecompute", "unknown_fixture", "snowflake"]) {
    node.adapter = adapter;
    node.compiledCode = "select case when true then (1 + 2) else 0 end as value";
    assert.match(injectEphemeralCtes(node, discovered, undefined, undefined, limits), /__dbt__cte__prep/, adapter);
    node.compiledCode = "select case when true then (1 + (2)) else 0 end as value";
    assert.throws(() => injectEphemeralCtes(node, discovered, undefined, undefined, limits), { code: "SQLPARSE_LIMIT_EXCEEDED" }, adapter);
  }
});

test("renders text and numeric filters with their options", async () => {
  const { root, discovered } = await createProject("select 1");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    const renderer = new TemplateRenderer({
      discovered,
      variables: { lines: "one\ntwo\n\nthree", labels: [{ name: "User01" }, { name: "User17" }], numbers: [2, 4, 6] },
    });
    const cases = [
      ["'hello world again' | truncate(10, true, '!', 0)", "hello wor!"],
      ["'hello world again' | truncate(10, false, '!', 0)", "hello!"],
      ["'hello' | truncate(10)", "hello"],
      ["'abc' | center(6)", " abc  "],
      ["'a-a-a' | replace('a', 'b', 2)", "b-b-a"],
      ["'ab' | replace('', '-', 2)", "-a-b"],
      ["var('lines') | indent('>', true, true)", ">one\n>two\n>\n>three"],
      ["var('labels') | join(', ', attribute='name')", "User01, User17"],
      ["var('numbers') | sum(start=3)", "15"],
      ["var('numbers') | min", "2"],
      ["var('numbers') | max", "6"],
      ["'3.14' | float", "3.14"],
      ["'bad' | float(7)", "7"],
      ["2.45 | round(1, 'ceil')", "2.5"],
      ["2.45 | round(1, 'floor')", "2.4"],
      ["1024 | filesizeformat(true)", "1.0 KiB"],
      ["1 | filesizeformat", "1 Byte"],
      ["{'title': 'a&b', 'hidden': none} | xmlattr", ' title="a&amp;b"'],
      ["var('labels') | first | pprint", "{'name': 'User01'}"],
      ["'abc' | first", "a"],
      ["'abc' | last", "c"],
      ["'--hello--' | trim('-')", "hello"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(model, `X{{ ${expression} }}X`).sql, `X${expected}X`, expression);
    }
    for (const expression of [
      "'hello' | truncate(-1)",
      "'hello' | center('bad')",
      "'hello' | replace('a')",
      "'hello' | indent(-1)",
      "'bad' | round",
      "['x'] | sum",
      "{'bad key': 'x'} | xmlattr",
      "'bad' | filesizeformat",
      "'hello' | join(',', attribute=[])",
    ]) {
      assert.throws(() => renderer.render(model, `{{ ${expression} }}`), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("covers Jinja collection filters and their optional paths", async () => {
  const { root, discovered } = await createProject("select 1");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    const values = {
      rows: [
        { name: "beta", active: true, score: 2, group: "B" },
        { name: "Alpha", active: false, score: 4 },
        { name: "gamma", active: true, score: 2, group: "a" },
      ],
      mapping: { zulu: 9, alpha: 1 },
      map: new Map([
        ["two", 2],
        ["one", 1],
      ]),
      set: new Set(["b", "a"]),
      typed: new Uint8Array([3, 4]),
      lines: "one\r\ntwo\n",
      words: ["one", "two", "three"],
    };
    const renderer = new TemplateRenderer({ discovered, variables: values, execute: false });
    const render = (expression) => renderer.render(model, `{{ ${expression} }}`).sql;

    assert.equal(render("undefined | default('missing')"), "missing");
    assert.equal(render("false | default('missing', true)"), "missing");
    assert.equal(render("'present' | d('missing')"), "present");
    assert.equal(render("'one two  three' | split | join('|')"), "one|two|three");
    assert.equal(render("'one two three' | split(maxsplits=1) | join('|')"), "one|two three");
    assert.equal(render("'one,two,three' | split(',', 1) | join('|')"), "one|two,three");
    assert.equal(render("'one\ntwo\n' | lines | join('|')"), "one|two");
    assert.equal(render("var('rows') | selectattr('active') | map(attribute='name') | join(',')"), "beta,gamma");
    assert.equal(render("var('rows') | rejectattr('score', 'gt', 3) | map(attribute='name') | join(',')"), "beta,gamma");
    assert.equal(render("var('words') | select('in', ['one', 'three']) | join(',')"), "one,three");
    assert.equal(render("var('rows') | sort(attribute='name') | map(attribute='name') | join(',')"), "Alpha,beta,gamma");
    assert.equal(render("['b', 'A', 'a'] | sort | join(',')"), "A,a,b");
    assert.equal(render("var('rows') | sort(attribute='score', reverse=true, case_sensitive=true) | map(attribute='name') | join(',')"), "Alpha,beta,gamma");
    assert.equal(render("var('rows') | groupby('group', default='other') | map(attribute=0) | join(',')"), "a,B,other");
    assert.equal(render("var('mapping') | dictsort(false, 'value', true) | map(attribute=0) | join(',')"), "zulu,alpha");
    assert.equal(render("var('rows') | sum(attribute='score', start=1)"), "9");
    assert.equal(render("var('words') | batch(2, 'x') | first | join(',')"), "one,two");
    assert.equal(render("var('words') | batch(linecount=2, fill_with='x') | last | join(',')"), "three,x");
    assert.equal(render("var('words') | slice(2, 'x') | last | join(',')"), "three,x");
    assert.equal(render("var('typed') | list | join(',')"), "3,4");
    assert.equal(render("var('map') | items | first | join(':')"), "two:2");
    assert.equal(render("var('set') | length"), "2");
    assert.equal(render("var('typed') | is_list"), "True");
    assert.equal(render("var('map') | is_list"), "False");
    assert.equal(render("var('words') | map('upper') | join(',')"), "ONE,TWO,THREE");
    assert.equal(render("var('rows') | unique(attribute='score') | map(attribute='name') | join(',')"), "beta,Alpha");
    assert.equal(render("'  alpha   beta ' | wordcount"), "2");
    assert.equal(render("'one two three' | wordwrap(7, false, '|', false)"), "one two|three");
    assert.equal(render("{'title': 'a&b', 'skip': none} | xmlattr(false)"), 'title="a&amp;b"');
    assert.equal(render("'hello world' | truncate(length=8, killwords=true, end='!', leeway=0)"), "hello w!");
    assert.equal(render("'hello world again' | truncate(13, false, '!', 0)"), "hello world!");
    assert.equal(renderer.render(model, "A{{ 'x' | center(4) }}B").sql, "A x  B");
    assert.equal(render("'a-b-c' | replace('-', '/', 1)"), "a/b-c");
    assert.equal(render("'a b' | indent('>', first=true, blank=true)"), ">a b");
    assert.equal(render("'%(name)s' | format({name: 'id'})"), "id");
    assert.equal(render("'%04d' | format(7)"), "0007");
    assert.equal(render("'%s' | format([1, 2])"), "[1, 2]");
    assert.equal(render("'x' ~ true"), "xTrue");
    assert.equal(render("1.0"), "1.0");
    assert.equal(render("4 / 2"), "2.0");
    assert.equal(render("'abc' | reverse"), "cba");
    assert.equal(render("var('mapping') | items | sort | first | join(':')"), "alpha:1");
    assert.equal(render("'{}' | fromjson | items | first | join(':')"), "");

    for (const expression of [
      "var('rows') | selectattr('missing', 'missing_test')",
      "var('rows') | groupby('missing', undefined)",
      "var('rows') | sum(attribute='name')",
      "var('words') | batch(0)",
      "var('words') | slice(0)",
      "'hello' | split(2)",
      "'hello' | split(',', maxsplits=1, split=';')",
    ]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("covers Jinja numeric conversions and uncommon value types", async () => {
  const { root, discovered } = await createProject("select 1");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    const renderer = new TemplateRenderer({
      discovered,
      variables: {
        mapping: new Map([
          ["left", 1],
          ["right", "two words"],
        ]),
        object: { zulu: 3, alpha: 1 },
        mixed: [1n, 2.5],
        dates: [new Date("2025-02-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z")],
        pairs: [
          ["alpha", true],
          ["beta", false],
        ],
        bytes: new Uint8Array([0, 15, 255]),
        mapWithEmptyValue: new Map([
          ["data-id", 1],
          ["skip", undefined],
        ]),
      },
      execute: false,
    });
    const render = (expression) => renderer.render(model, `{{ ${expression} }}`).sql;

    assert.equal(render("'ff' | int(0, 16)"), "255");
    assert.equal(render("'-0xff' | int(base=0)"), "-255");
    assert.equal(render("'١٢' | int"), "12");
    assert.equal(render("4.9 | int"), "4");
    assert.equal(render("true | int"), "1");
    assert.equal(render("none | int(7)"), "7");
    assert.equal(render("'bad' | int(9)"), "9");
    assert.equal(render("1.25 | round(1, 'ceil')"), "1.3");
    assert.equal(render("true | round"), "1");
    assert.equal(render("-4 | abs"), "4");
    assert.equal(render("var('mapping') | first"), "left");
    assert.equal(render("var('mapping') | last"), "right");
    assert.equal(render("var('object') | items | sort | first | join(':')"), "alpha:1");
    assert.equal(render("var('mapping') | urlencode"), "left=1&right=two+words");
    assert.equal(render("'ä b/ü' | urlencode"), "%C3%A4%20b/%C3%BC");
    assert.equal(render("var('mapWithEmptyValue') | xmlattr(false)"), 'data-id="1"');
    assert.equal(render("var('bytes') | pprint"), "bytes.fromhex('00 0f ff')");
    assert.equal(render("var('mixed') | sort | join(',')"), "1,2.5");
    assert.equal(render("var('dates') | sort | first | datetimeformat(format='iso', tz='UTC')"), "2025-01-01T00:00:00+00:00");
    assert.equal(render("var('pairs') | selectattr(1, 'eq', true) | map(attribute=0) | join(',')"), "alpha");
    assert.equal(render("var('object') | min(attribute='zulu') | pprint"), "'zulu'");
    assert.equal(render("[] | max | default('empty')"), "empty");
    assert.equal(render("'' | capitalize"), "");
    assert.equal(render("'thing' | pluralize('s', 'es')"), "es");

    assert.throws(() => render("undefined | int"), { code: "TEMPLATE_RENDER_ERROR" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("links URLs and email addresses with Jinja options", async () => {
  const { root, discovered } = await createProject("select 1");
  try {
    const model = discovered.nodes.find((node) => node.resourceType === "model");
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["'www.example.com' | urlize", '<a href="https://www.example.com" rel="noopener">www.example.com</a>'],
      ["'a@example.com mailto:b@example.com' | urlize", '<a href="mailto:a@example.com">a@example.com</a> <a href="mailto:b@example.com">b@example.com</a>'],
      ["'(https://example.com).' | urlize", '(<a href="https://example.com" rel="noopener">https://example.com</a>).'],
      ["'https://example.com' | urlize(5, true, '_blank')", '<a href="https://example.com" rel="nofollow noopener" target="_blank">https...</a>'],
      ["'ftp://example.com' | urlize(extra_schemes=['ftp://'])", '<a href="ftp://example.com" rel="noopener">ftp://example.com</a>'],
      ["'plain text' | urlize", "plain text"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(model, `{{ ${expression} }}`).sql, expected, expression);
    }
    assert.throws(() => renderer.render(model, "{{ 'x' | urlize(extra_schemes=['!']) }}"), { code: "TEMPLATE_RENDER_ERROR" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
