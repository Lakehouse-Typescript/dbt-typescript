import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import nunjucks from "nunjucks";
import { parse } from "yaml";
import { ProjectYamlRenderer, TemplateRenderer } from "../dist/compiler/renderer.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";
import { buildManifest } from "../dist/project/manifest.js";
import { beginCliLogging } from "../dist/core/logging.js";
import { setDbtWarningPolicy } from "../dist/core/warnings.js";

const jinjaTextExpected = (value) => (typeof value === "boolean" ? (value ? "True" : "False") : String(value));

test("formats equal map keys and empty Jinja values", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const mapping = new Map([
      [{ id: 1 }, "first"],
      [{ id: 1 }, "second"],
    ]);
    assert.equal(renderer.render(node, "{{ mapping | pprint }}", { mapping }).sql, "{{'id': 1}: 'first', {'id': 1}: 'second'}");
    assert.equal(renderer.render(node, "[{{ missing | string }}]|{{ missing | items | length }}").sql, "[]|0");
  });
});

test("formats Jinja scalar values and rounds decimal ties like Python", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["none | trim", "None"],
      ["false | trim", "False"],
      ["['a', 'b'] | trim", "['a', 'b']"],
      ["none | wordcount", "1"],
      ["false | wordcount", "1"],
      ["42 | wordcount", "1"],
      ["['a', 'b'] | wordcount", "2"],
      ["true | abs", "1"],
      ["true | round(1)", "1"],
      ["1.25 | round(1)", "1.2"],
      ["-1.25 | round(1)", "-1.2"],
      ["2.675 | round(2)", "2.67"],
      ["2.5 | round", "2"],
      ["3.5 | round", "4"],
      ["125 | round(-1)", "120"],
      ["135 | round(-1)", "140"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, `X{{ ${expression} }}X`).sql, `X${expected}X`, expression);
    }
  });
});

test("wraps whitespace, hyphenated words, and Unicode like Jinja", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["  mixed CASE \n line  two\n", "wordwrap(8)", "  mixed\nCASE\n line\ntwo"],
      ["abc\tdef", "wordwrap(8)", "abc\tdef"],
      ["👩‍💻 analytics", "wordwrap(8)", "👩‍💻 anal\nytics"],
      ["a  b\r\nc", "wordwrap(8)", "a  b\nc"],
      ["one-two.three/four", "wordwrap(8)", "one-two.\nthree/fo\nur"],
      ["Look, goof-ball -- use the -b option!", "wordwrap(12, true, '|', true)", "Look, goof-|ball -- use|the -b|option!"],
      ["Look, goof-ball -- use the -b option!", "wordwrap(12, true, '|', false)", "Look,|goof-ball --|use the -b|option!"],
      ["alpha abcdefghijklmnop omega", "wordwrap(8, true, '|')", "alpha ab|cdefghij|klmnop|omega"],
      ["alpha abcdefghijklmnop omega", "wordwrap(8, false, '|')", "alpha|abcdefghijklmnop|omega"],
      ["  \n\n  ", "wordwrap(5, true, '|')", "||"],
      ["école-élève  中文-示例", "wordwrap(6, true, '|')", "école-|élève|中文-示例"],
    ];
    for (const [value, filter, expected] of cases) {
      assert.equal(renderer.render(node, `X{{ value | ${filter} }}X`, { value }).sql, `X${expected}X`, filter);
    }
  });
});

test("escapes link attributes and preserves email addresses when URL text is shortened", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (value, options) => renderer.render(node, "{{ value | urlize(12, true, target, rel) }}", { value, ...options }).sql;
    assert.equal(
      render("https://münchen.de/straße", { target: '_blank"<', rel: "external &test" }),
      '<a href="https://münchen.de/straße" rel="&amp;test external nofollow noopener" target="_blank&#34;&lt;">https://münc...</a>',
    );
    assert.equal(
      render("user@example.com mailto:hello@example.com", {}),
      '<a href="mailto:user@example.com">user@example.com</a> <a href="mailto:hello@example.com">hello@example.com</a>',
    );
  });
});

test("links URLs with balanced punctuation, Unicode hosts, and escaped query strings", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["https://127.0.0.1:8443/path", '<a href="https://127.0.0.1:8443/path" rel="noopener">https://127.0.0.1:8443/path</a>'],
      ["https://[::1]/a", '<a href="https://[::1]/a" rel="noopener">https://[::1]/a</a>'],
      ["<https://example.com>", '&lt;<a href="https://example.com" rel="noopener">https://example.com</a>&gt;'],
      ["(https://example.com/a(b)).", '(<a href="https://example.com/a(b)" rel="noopener">https://example.com/a(b)</a>).'],
      ["https://example.com/(a(b)c))", '<a href="https://example.com/(a(b)c))" rel="noopener">https://example.com/(a(b)c))</a>'],
      ["https://example.com/a?x=1&y=2", '<a href="https://example.com/a?x=1&amp;y=2" rel="noopener">https://example.com/a?x=1&amp;y=2</a>'],
      ["https://münchen.de/straße", '<a href="https://münchen.de/straße" rel="noopener">https://münchen.de/straße</a>'],
      ["first.last+tag@example.com", '<a href="mailto:first.last+tag@example.com">first.last+tag@example.com</a>'],
      ["example.io [www.example.com]", "example.io [www.example.com]"],
      ["www.example.com...", '<a href="https://www.example.com" rel="noopener">www.example.com</a>...'],
      ["plain & text <b>bold</b>", "plain &amp; text &lt;b&gt;bold&lt;/b&gt;"],
    ];
    for (const [value, expected] of cases) {
      assert.equal(renderer.render(node, "{{ value | urlize }}", { value }).sql, expected, value);
    }
  });
});

test("formats file sizes across decimal and binary unit boundaries", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const format = (size, binary) => renderer.render(node, "{{ size | filesizeformat(binary) }}", { size, binary }).sql;
    for (const [binary, base, units] of [
      [false, 1000, ["kB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"]],
      [true, 1024, ["KiB", "MiB", "GiB", "TiB", "PiB", "EiB", "ZiB", "YiB"]],
    ]) {
      assert.equal(format(1, binary), "1 Byte");
      assert.equal(format(-1, binary), "-1 Bytes");
      assert.equal(format(base - 1, binary), `${base - 1} Bytes`);
      for (const [index, unit] of units.entries()) {
        assert.equal(format(base ** (index + 1), binary), `1.0 ${unit}`);
      }
      assert.equal(format(base ** 9, binary), `${base.toFixed(1)} ${units.at(-1)}`);
      assert.equal(format(Infinity, binary), `inf ${units.at(-1)}`);
      assert.equal(format(NaN, binary), `nan ${units.at(-1)}`);
      assert.throws(() => format(-Infinity, binary), { code: "TEMPLATE_RENDER_ERROR" });
    }
    assert.throws(() => format("invalid", false), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-context-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: context_fixture\nversion: '1.0'\nconfig-version: 2\nvars:\n  project_value: 7\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    await writeFile(path.join(root, "models", "report.sql"), "select 1 as id");
    await writeFile(
      path.join(root, "models", "properties.yml"),
      "version: 2\nsources:\n  - name: raw\n    schema: raw_data\n    tables:\n      - name: orders\nmodels:\n  - name: report\n    description: Report\n",
    );
    await writeFile(path.join(root, "models", "docs.md"), "{% docs order_details %}Order details{% enddocs %}");
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const node = discovered.nodes.find((entry) => entry.name === "report");
    assert.ok(node);
    await run({ root, discovered, node });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("uses declared local schemas for the current relation during compilation", async () => {
  await fixture(async ({ root }) => {
    await writeFile(
      path.join(root, "models", "properties.yml"),
      "version: 2\nmodels:\n  - name: report\n    config:\n      static_analysis_config:\n        schema_origin: local\n    columns:\n      - name: id\n        data_type: integer\n",
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const node = discovered.nodes.find((entry) => entry.name === "report");
    assert.equal(node.config.schemaOrigin, "local");
    const template = "{{ adapter.get_relation(this).type }}";
    for (const which of [undefined, "compile", "check"]) {
      const renderer = new TemplateRenderer({ discovered, ...(which ? { which } : {}) });
      assert.equal(renderer.render(node, template).sql, "table", which);
    }
    const lookups = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => name,
      renderRelation: ({ identifier }) => identifier,
      getRelationMetadata: async (relation) => {
        lookups.push(relation.identifier);
        return null;
      },
    };
    const execution = new TemplateRenderer({ discovered, adapter, execute: true, which: "run" });
    assert.equal((await execution.renderExecuting(node, "{{ adapter.get_relation(this) is none }}")).sql, "True");
    assert.deepEqual(lookups, [node.alias]);
  });
});

test("reports an incompatible Jinja runtime before rendering", async () => {
  await fixture(({ discovered }) => {
    for (const [object, key] of [
      [nunjucks, "runtime"],
      [nunjucks.runtime, "contextOrFrameLookup"],
      [nunjucks, "compiler"],
      [nunjucks.compiler.Compiler.prototype, "compileFunCall"],
    ]) {
      const original = object[key];
      try {
        object[key] = undefined;
        assert.throws(() => new TemplateRenderer({ discovered }), { code: "UNSUPPORTED_JINJA_RUNTIME" });
      } finally {
        object[key] = original;
      }
    }
  });
});

test("replaces macro calls without changing quoted text or longer names", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      macroOverrides: { answer: 42, "pkg.label": "paid", absent: null, enabled: true, items: ["a", "b"] },
    });
    const rendered = renderer.render(
      node,
      "{{ answer(nested(1, 'x)')) }}|{{ pkg.label (2) }}|{{ absent() is none }}|{{ enabled() }}|{{ items() | join(',') }}|{{ 'answer(1)' }}",
    );
    assert.equal(rendered.sql, "42|paid|True|True|a,b|answer(1)");
    assert.equal(renderer.render(node, "{{ 'answer' }}").sql, "answer");
    assert.equal(renderer.render(node, `{{ answer('it\\'s )', nested(1, "(x)")) }}`).sql, "42");
    assert.throws(() => renderer.render(node, "{{ answer(1 }}"), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("renders dictionaries with computed keys and nested values", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const rendered = renderer.render(node, "{{ {('order' ~ '_id'): 7, ('sta' ~ 'tus'): ['open', 'paid']} | tojson }}");
    assert.deepEqual(JSON.parse(rendered.sql), { order_id: 7, status: ["open", "paid"] });
  });
});

test("preserves Jinja literals and delimiters across multiline tags", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ['{{ "first\r\nsecond" }}', "first\r\nsecond"],
      ['{{ "first\\\r\nsecond" }}', "firstsecond"],
      ['{{ "literal }} and %}" }}', "literal }} and %}"],
      ["{{ 'items.append(1)' }}", "items.append(1)"],
      ["{{ \"'hello'.format(1)\" }}", "'hello'.format(1)"],
      ["{{ 'it\\'s True and None' }}", "it's True and None"],
      ["{{ 'hello {}'.format('world') }}", "hello world"],
      ["{{ \"items.update({'a': 1})\" }}", "items.update({'a': 1})"],
      ["{{ \"{('a' ~ 'b'): 1}\" }}", "{('a' ~ 'b'): 1}"],
      ["{{ [True, False, None] | tojson }}", "[true, false, null]"],
      ["{% set truth = True %}{% if truth %}TrueValue{% endif %}", "TrueValue"],
      ["{% set ns = namespace(values=[]) %}{% do ns.values.append(1) %}{% set ns.values = ns.values + [2] %}{{ ns.values | join(',') }}", "1,2"],
      ["{% set ns = namespace(values={'a': 1}) %}{% do ns.values.update({'b': 2}) %}{{ ns.values.b }}", "2"],
    ];
    for (const [source, expected] of cases) assert.equal(renderer.render(node, source).sql, expected, source);
  });
});

test("measures iterable and array-like values and strips incomplete HTML", async () => {
  await fixture(({ discovered, node }) => {
    class SizedValue {
      length = 4;
    }
    class IterableValue {
      *[Symbol.iterator]() {
        yield 1;
        yield 2;
      }
    }
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: { sized: new SizedValue(), iterable: new IterableValue(), bytes: new Uint8Array([1, 2, 3]) },
    });
    assert.equal(renderer.render(node, "{{ sized | length }}|{{ iterable | length }}|{{ bytes | length }}").sql, "4|2|3");
    assert.equal(renderer.render(node, "{{ value | striptags }}", { value: "hello <!-- unfinished" }).sql, "hello <!-- unfinished");
  });
});

test("resolves information schema views and registered materialization relations", async () => {
  await fixture(({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      quote: (name) => `"${name}"`,
      renderRelation: ({ schema, identifier }) => `${schema}.${identifier}`,
      getRelationMetadata: async () => {
        throw new Error("Unexpected warehouse lookup");
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true, infoSchemaTables: new Map([["tables", "TABLES"]]) });
    assert.equal(renderer.render(node, "{{ info_schema(' dbt.Tables ') }}").sql, '"TABLES"');
    for (const value of ["'missing'", "none"]) {
      assert.throws(() => renderer.render(node, `{{ info_schema(${value}) }}`), {
        code: "TEMPLATE_RENDER_ERROR",
        message: /Information Schema view.*not available/,
      });
    }
    renderer.registerMaterializationRelations({ relations: [{ schema: "main", identifier: "created", type: "view" }, null] }, null);
    renderer.registerMaterializationRelations(undefined, { schema: "main", identifier: "fallback" });
    const source =
      "{% set a = adapter.get_relation(none, 'main', 'created') %}{% set b = adapter.get_relation(none, 'main', 'fallback') %}{{ a.type }}|{{ b.type }}";
    assert.equal(renderer.render(node, source).sql, "view|table");
  });
});

test("merges inherited and macro configuration for generic tests", async () => {
  await fixture(async ({ root }) => {
    await mkdir(path.join(root, "macros"));
    await writeFile(
      path.join(root, "dbt_project.yml"),
      "name: context_fixture\nversion: '1.0'\nconfig-version: 2\ndata_tests:\n  context_fixture:\n    +tags: [inherited]\n    +meta: {team: finance}\n",
    );
    await writeFile(
      path.join(root, "macros", "check.sql"),
      "{% test check_value(model, column_name) %}{{ config(tags=['macro'], meta={'owner': 'macro', 'extra': 1}) }}select {{ column_name }} from {{ model }}{% endtest %}",
    );
    await writeFile(
      path.join(root, "models", "properties.yml"),
      [
        "version: 2",
        "models:",
        "  - name: orders",
        "    columns:",
        "      - name: id",
        "        data_tests:",
        "          - check_value:",
        "              name: checked_id",
        "              config:",
        "                tags: [override]",
        "                meta: {owner: config}",
      ].join("\n"),
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const check = discovered.nodes.find((node) => node.name === "checked_id");
    assert.ok(check);
    const rendered = new TemplateRenderer({ discovered }).render(check);
    assert.match(rendered.sql, /select id from .*orders/i);
    assert.deepEqual(new Set(rendered.config.tags), new Set(["inherited", "macro", "override"]));
    assert.deepEqual(rendered.config.meta, { team: "finance", owner: "config", extra: 1 });
  });
});

test("keeps optional generic test tags and metadata absent when every layer omits them", async () => {
  await fixture(async ({ root }) => {
    await mkdir(path.join(root, "macros"));
    await writeFile(path.join(root, "macros", "empty_config.sql"), "{% test empty_config(model) %}select 1 as id{% endtest %}");
    await writeFile(path.join(root, "models", "properties.yml"), "version: 2\nmodels:\n  - name: report\n    data_tests:\n      - empty_config\n");
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const check = discovered.nodes.find((node) => node.resourceType === "test" && node.name.includes("empty_config"));
    assert.ok(check);
    const rendered = new TemplateRenderer({ discovered }).render(check);
    assert.equal(rendered.config.tags, undefined);
    assert.equal(rendered.config.meta, undefined);
  });
});

test("runs hooks in and out of transactions in the requested order", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => name,
      renderRelation: ({ identifier }) => identifier,
      execute: async (sql) => {
        calls.push(sql);
        return { columns: [], rows: [], rowCount: 0 };
      },
    };
    const hooks = [
      { sql: "select {{ var('project_value') }}", transaction: true },
      { sql: "select 8", transaction: false },
      { sql: " ", transaction: true },
      null,
    ];
    const source = "{{ run_hooks(hooks, inside_transaction=true) }}{{ run_hooks(hooks, inside_transaction=false) }}";
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true, contextOverrides: { hooks } });
    const rendered = await renderer.renderExecuting(node, source);
    assert.deepEqual(calls, ["BEGIN TRANSACTION", "select 7", "COMMIT", "select 8"]);
    assert.deepEqual(rendered.runQueries, ["select 7", "select 8"]);
    assert.equal(new TemplateRenderer({ discovered, contextOverrides: { hooks } }).render(node, source).sql, "");
  });
});

test("runs unfiltered hooks with their individual transaction settings", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => name,
      renderRelation: ({ identifier }) => identifier,
      execute: async (sql) => {
        calls.push(sql);
        return { columns: [], rows: [], rowCount: 0 };
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    const hooks = ["select 1", { sql: "select 2", transaction: false }, { sql: "select 3", transaction: true }, null, { sql: " " }];
    const rendered = await renderer.renderExecuting(node, "{{ run_hooks(hooks) }}", { hooks });
    await renderer.commitOpenTransaction();
    assert.deepEqual(calls, ["BEGIN TRANSACTION", "select 1", "COMMIT", "select 2", "BEGIN TRANSACTION", "select 3", "COMMIT"]);
    assert.deepEqual(rendered.runQueries, ["select 1", "select 2", "select 3"]);
    calls.length = 0;
    await renderer.renderExecuting(node, "{{ run_hooks(hook) }}", { hook: "select 4" });
    await renderer.commitOpenTransaction();
    assert.deepEqual(calls, ["BEGIN TRANSACTION", "select 4", "COMMIT"]);
  });
});

test("maps filters and slices over native values", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["['banana', 'apple'] | map('replace', 'a', 'x', count=1) | join(',')", "bxnana,xpple"],
      ["[{'label': 'one'}, {'label': 'two'}] | map('label') | join(',')", "one,two"],
      ["'abcdef' | slice_range(1, 4)", "bcd"],
      ["[1, 2, 3] | slice_range('invalid', 2) | join(',')", "1,2"],
      ["42 | slice_range(1, 2)", "42"],
      ["'a\\r\\nb\\n' | lines | join('|')", "a|b"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, `{{ ${expression} }}`).sql, expected, expression);
    }
  });
});

test("handles missing relation and result arguments in templates", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["adapter.type()", "duckdb"],
      ["adapter.quote('order')", '"order"'],
      ["adapter.render_relation(none)", ""],
      ["adapter.get_columns_in_table('main', none) | length", "0"],
      ["adapter.already_exists('main', none)", "False"],
      ["load_result(none) is undefined", "True"],
      ["store_result(none, {}, {})", ""],
      ["run_query(42) is none", "True"],
      ["dbt.concat('orders')", "concat(orders)"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, `{{ ${expression} }}`).sql, expected, expression);
    }
    for (const expression of ["doc()", "env_var(none)", "var(none)"]) {
      assert.throws(() => renderer.render(node, `{{ ${expression} }}`), undefined, expression);
    }
  });
});

test("resolves deferred relations with selection, state preference, and local existence", async () => {
  await fixture(async ({ discovered, node }) => {
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    const deferredRelations = new Map([[orders.uniqueId, { relation: { database: "prod", schema: "analytics", identifier: "old_orders" }, type: "view" }]]);
    const adapter = {
      type: "duckdb",
      quote: (name) => `"${name}"`,
      renderRelation: ({ database, schema, identifier }) => [database, schema, identifier].filter(Boolean).join("."),
      getRelationMetadata: async () => null,
    };
    const source = "select * from {{ ref('orders') }}";
    const state = new TemplateRenderer({ discovered, adapter, defer: true, favorState: true, deferredRelations });
    assert.match(state.render(node, source).sql, /prod\.analytics\.old_orders/);
    const selected = new TemplateRenderer({
      discovered,
      adapter,
      defer: true,
      favorState: true,
      deferredRelations,
      deferSelectedIds: new Set([orders.uniqueId]),
    });
    assert.doesNotMatch(selected.render(node, source).sql, /old_orders/);
    const local = new TemplateRenderer({ discovered, adapter, execute: true, defer: true, deferredRelations });
    assert.match((await local.renderExecuting(node, source)).sql, /prod\.analytics\.old_orders/);
    const overridden = new TemplateRenderer({
      discovered,
      adapter,
      defer: true,
      favorState: true,
      deferredRelations,
      relationOverrides: new Map([[orders.uniqueId, "fixture_orders"]]),
    });
    assert.match(overridden.render(node, source).sql, /fixture_orders/);
  });
});

test("records references in project hooks in the manifest graph", async () => {
  await fixture(async ({ root }) => {
    const projectFile = path.join(root, "dbt_project.yml");
    await writeFile(
      projectFile,
      "name: context_fixture\nversion: '1.0'\nconfig-version: 2\non-run-start:\n  - \"select * from {{ ref('orders') }}\"\non-run-end:\n  - \"select * from {{ source('raw', 'orders') }}\"\n",
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const renderer = new TemplateRenderer({ discovered });
    const hooks = renderer.resolveProjectHookDependencies();
    assert.equal(hooks.size, 2);
    assert.deepEqual([...hooks.values()].map((hook) => hook.phase).sort(), ["on-run-end", "on-run-start"]);
    const manifest = buildManifest(discovered);
    const operations = Object.values(manifest.nodes).filter((entry) => entry.resource_type === "operation");
    assert.ok(operations.some((entry) => entry.depends_on.nodes.includes("model.context_fixture.orders")));
    assert.ok(operations.some((entry) => entry.depends_on.nodes.includes("source.context_fixture.raw.orders")));
  });
});

test("renders project variables, environment values, docs, and serialization helpers", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered, variables: { project_value: 9 }, environmentVariables: { CONTEXT_VALUE: "abc" } });
    const rendered = renderer.render(
      node,
      [
        "{{ var('project_value') }}|{{ var('missing', 3) }}|{{ var.has_var('project_value') }}",
        "{{ env_var('CONTEXT_VALUE') }}|{{ env_var('CONTEXT_MISSING', 'fallback') }}|{{ doc('order_details') }}",
        "{{ fromjson('{\"x\": 2}').x }}|{{ fromyaml('x: 4').x }}|{{ local_md5('abc') }}",
        "{{ set([1, 1, 2]) | join(',') }}|{{ zip([1, 2], ['a']) | length }}",
        "{{ dbt.type_int() }}|{{ dbt.concat(['a', 'b']) }}|{{ equals('a', 'b') }}",
      ].join("\n"),
    );
    assert.match(rendered.sql, /9\|3\|True/);
    assert.match(rendered.sql, /abc\|fallback\|Order details/);
    assert.match(rendered.sql, /2\|4\|900150983cd24fb0d6963f7d28e17f72/);
    assert.match(rendered.sql, /1,2\|1/);
    assert.match(rendered.sql, /INTEGER\|concat\(a, b\)\|a = b/);
    assert.ok(discovered.projectEnvVars.includes("CONTEXT_VALUE"));
    for (const [source, message] of [
      ["{{ var('absent') }}", /Required var/],
      ["{{ env_var('DBT_ENV_SECRET_TOKEN') }}", /Secret environment variables/],
      ["{{ env_var('CONTEXT_MISSING') }}", /was not set/],
      ["{{ doc('missing') }}", /Documentation block/],
      ["{{ exceptions.raise_compiler_error('stop') }}", /stop/],
    ])
      assert.throws(
        () => renderer.render(node, source),
        (error) => error.code === "TEMPLATE_RENDER_ERROR" && message.test(error.message),
      );
  });
});

test("tracks model and source references and reports invalid references", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const rendered = renderer.render(node, "select * from {{ ref('orders') }} join {{ source('raw', 'orders') }} on true");
    assert.match(rendered.sql, /orders/);
    assert.equal(rendered.refs.length, 1);
    assert.deepEqual(rendered.sources, [["raw", "orders"]]);
    assert.ok(node.dependsOn.includes("model.context_fixture.orders"));
    for (const [source, message] of [
      ["{{ ref('missing') }}", /unknown model/],
      ["{{ ref() }}", /requires a model name/],
      ["{{ source('raw', 'missing') }}", /unknown source/],
      ["{{ source('raw') }}", /requires source and table names/],
    ])
      assert.throws(
        () => renderer.render(node, source),
        (error) => error.code === "TEMPLATE_RENDER_ERROR" && message.test(error.message),
      );
  });
});

test("renders DuckDB external sources with supported location formats", async () => {
  await fixture(({ discovered, node }) => {
    const source = discovered.sources[0];
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb", schema: "main" } });
    const render = () => renderer.render(node, "select * from {{ source('raw', 'orders') }}").sql;
    for (const [formatter, location] of [
      ["newstyle", "data/{source_name}/{identifier}.parquet"],
      ["oldstyle", "data/%(source_name)s/%(identifier)s.parquet"],
      ["template", "data/$" + "{source_name}/$identifier.parquet"],
    ]) {
      Object.assign(source.config, { external_location: location, formatter });
      assert.match(render(), /'data\/raw\/orders\.parquet'/);
    }
    discovered.catalogs.push({ name: "files", type: "local_filesystem", config: { duckdb: { root_path: "/warehouse/", default_schema: "external" } } });
    Object.assign(source.config, { catalog_name: "files", external_location: "{identifier}.parquet", formatter: "newstyle" });
    assert.match(render(), /'\/warehouse\/orders\.parquet'/);
    source.config.external_location = "read_parquet('orders.parquet')";
    assert.match(render(), /read_parquet\('orders\.parquet'\)/);
    source.config.formatter = "unknown";
    assert.throws(render, { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("resolves flag values across project, profile, and invocation settings", async (t) => {
  const previous = process.env.DBT_ENGINE_FAIL_FAST;
  delete process.env.DBT_ENGINE_FAIL_FAST;
  t.after(() => {
    if (previous === undefined) delete process.env.DBT_ENGINE_FAIL_FAST;
    else process.env.DBT_ENGINE_FAIL_FAST = previous;
  });
  await fixture(({ discovered, node }) => {
    discovered.project.config.raw.flags = { fail_fast: true, quiet: true, partial_parse: false };
    const renderer = new TemplateRenderer({
      discovered,
      profile: { profileName: "analytics", profilesPath: "/tmp/profiles.yml", globalConfig: { quiet: false, log_level: "warn" } },
      runtimeFlags: { USER_SETTINGS_FLAGS: { quiet: false, introspect: false }, FULL_REFRESH: true },
    });
    const template =
      "{{ flags.FAIL_FAST }}|{{ flags.fail_fast }}|{{ flags.QUIET }}|{{ flags.PARTIAL_PARSE }}|{{ flags.LOG_LEVEL }}|{{ flags.INTROSPECT }}|{{ flags.FULL_REFRESH }}";
    assert.equal(renderer.render(node, template).sql, "True|True|True|False|warn|False|True");
    assert.equal(renderer.render(node, "{{ 'fail_fast' in flags }}|{{ 'FAIL_FAST' in flags }}|{{ 'missing_flag' in flags }}").sql, "True|True|False");
    process.env.DBT_ENGINE_FAIL_FAST = "false";
    assert.match(renderer.render(node, template).sql, /^False\|False\|/);
    const override = new TemplateRenderer({ discovered, failFast: true });
    assert.match(override.render(node, template).sql, /^True\|True\|/);
  });
});

test("renders SQL helpers and schema naming macros", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb", schema: "analytics", targetName: "prod" } });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    assert.equal(render("dbt.type_string()"), "VARCHAR");
    assert.equal(render("dbt.type_bigint() ~ ',' ~ dbt.type_numeric() ~ ',' ~ dbt.type_float()"), "BIGINT,DECIMAL,DOUBLE");
    assert.equal(render("dbt.type_boolean() ~ ',' ~ dbt.type_timestamp() ~ ',' ~ dbt.type_date()"), "BOOLEAN,TIMESTAMP,DATE");
    assert.equal(render("dbt.hash('id')"), "md5(id)");
    assert.equal(render("dbt.safe_cast('id', 'int')"), "try_cast(id as int)");
    assert.equal(render("dbt.date('created_at')"), "cast(created_at as date)");
    assert.equal(render("dbt.current_timestamp()"), "current_timestamp");
    assert.equal(render("generate_schema_name(' sales ')"), "analytics_sales");
    assert.equal(render("generate_schema_name(none)"), "analytics");
    assert.equal(render("generate_schema_name_for_env('sales')"), "sales");
    assert.equal(render("generate_schema_name_for_env('  ')"), "analytics");
    assert.equal(render("get_where_subquery('orders')"), "orders");
    assert.equal(
      renderer.render(node, `{{ config(where="status = 'open'") }}{{ get_where_subquery('orders') }}`).sql,
      "(select * from orders where status = 'open') dbt_subquery",
    );
    assert.equal(render("set_strict([1, 1, 2]) | join(',')"), "1,2");
    assert.equal(render("zip_strict([1, 2], ['a']) | length"), "1");
    assert.equal(render("fromjson('bad', 'fallback')"), "fallback");
  });
});

test("reads required and optional model and metadata configuration", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const config = "{{ config(materialized='table', meta={'owner': 'finance'}) }}";
    const render = (expression) => renderer.render(node, config + "{{ " + expression + " }}").sql;
    assert.equal(render("config.get('materialized')"), "table");
    assert.equal(render("config.require('materialized')"), "table");
    assert.equal(render("config.get('absent', 'view')"), "view");
    assert.equal(render("config.meta_get('owner')"), "finance");
    assert.equal(render("config.meta_require('owner')"), "finance");
    assert.equal(render("config.meta_get('absent', 'unknown')"), "unknown");
    for (const expression of ["config.require('absent')", "config.meta_require('absent')"]) {
      assert.throws(() => render(expression), /Required .* configuration/);
    }
  });
});

test("warns when config access is used for a custom metadata key", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(String(message)));
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, "{{ config(meta={'owner': 'finance'}) }}{{ " + expression + " }}").sql;
    assert.equal(render("config.get('owner')"), "");
    assert.throws(() => render("config.require('owner')"), {
      code: "TEMPLATE_RENDER_ERROR",
      message: /Required config configuration "owner" was not provided/,
    });
    assert.equal(warnings.length, 2);
    assert.ok(warnings.some((message) => /use config\.meta_get\('owner'\)/i.test(message)));
    assert.ok(warnings.some((message) => /use config\.meta_require\('owner'\)/i.test(message)));
  });
});

test("merges model configuration aliases, hooks, grants and version pointers", async () => {
  await fixture(({ discovered, node }) => {
    node.config.preHook = ["select 1"];
    node.config.postHook = ["select 2"];
    node.config.grants = { select: ["reader"] };
    node.config.latestVersionPointer = { enabled: true, alias: "latest" };
    node.unrenderedConfig = { ...node.config };
    const overrides = {
      pre_hook: "select 3",
      post_hook: ["select 4"],
      grants: { "+select": ["analyst", "reader"] },
      incremental_strategy: "merge",
      unique_key: "id",
      on_schema_change: "fail",
      persist_docs: { relation: true },
      full_refresh: false,
      event_time: " created_at ",
      static_analysis: "strict",
      batch_size: "day",
      concurrent_batches: false,
      latest_version_pointer: { alias: "current" },
    };
    const rendered = new TemplateRenderer({ discovered, contextOverrides: { overrides } }).render(node, "{{ config(overrides) }}select 1");
    assert.equal(rendered.sql, "select 1");
    for (const [key, value] of Object.entries({
      preHook: ["select 1", "select 3"],
      postHook: ["select 2", "select 4"],
      grants: { select: ["reader", "analyst"] },
      incrementalStrategy: "merge",
      uniqueKey: "id",
      onSchemaChange: "fail",
      persistDocs: { relation: true },
      fullRefresh: false,
      eventTime: "created_at",
      staticAnalysis: "strict",
      batchSize: "day",
      concurrentBatches: false,
      latestVersionPointer: { enabled: true, alias: "current" },
    }))
      assert.deepEqual(rendered.config[key], value, key);
  });
});

test("renders native YAML values and restores the renderer after errors", async () => {
  await fixture(({ root, discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    assert.throws(() => renderer.renderYamlWithNativeValues(node, "{{ var('missing') }}"));
    assert.equal(renderer.render(node, "{{ '42' | as_number }}").sql, "42");
    const yaml = new ProjectYamlRenderer({
      project: discovered.project,
      resourceProjects: discovered.resourceProjects,
      macroFiles: discovered.macroFiles,
      docs: discovered.docs,
    });
    assert.deepEqual(
      parse(yaml.renderSchema("value: {{ '42' | as_number }}\nflag: {{ true | as_bool }}", path.join(root, "models/properties.yml"), "context_fixture")),
      { value: 42, flag: true },
    );
    assert.equal(yaml.render("{{ var('project_value') }}", path.join(root, "dbt_project.yml"), "context_fixture").trim(), "7");
  });
});

test("converts text, booleans and numbers in SQL and native YAML", async () => {
  await fixture(({ root, discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    for (const [expression, expected] of [
      ["false | as_text", "False"],
      ["none | as_text", "None"],
      ["'False' | as_bool", "False"],
      ["'42.5' | as_number", "42.5"],
    ]) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}").sql, expected, expression);
    }
    for (const expression of ["'invalid' | as_bool", "'invalid' | as_number"]) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}").sql, "invalid");
    }
    const yaml = new ProjectYamlRenderer({
      project: discovered.project,
      resourceProjects: discovered.resourceProjects,
      macroFiles: discovered.macroFiles,
      docs: discovered.docs,
    });
    const rendered = yaml.renderSchema(
      "identifier: {{ '123' | as_text }}\nenabled: {{ 'False' | as_bool }}\namount: {{ '42.5' | as_number }}",
      path.join(root, "models/properties.yml"),
      "context_fixture",
    );
    assert.deepEqual(parse(rendered), { identifier: "123", enabled: false, amount: 42.5 });
  });
});

test("renders string and list slices with omitted and dynamic bounds", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered, contextOverrides: { values: [1, 2, 3, 4], text: "abcd", start: 1 } });
    for (const [expression, expected] of [
      ["values[1:3] | join(',')", "2,3"],
      ["values[:2] | join(',')", "1,2"],
      ["values[start:] | join(',')", "2,3,4"],
      ["values[-2:] | join(',')", "3,4"],
      ["text[:2]", "ab"],
      ["text[start:-1]", "bc"],
      ["text[:]", "abcd"],
    ]) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}").sql, expected, expression);
    }
  });
});

test("writes Jinja log and print messages with the configured print flag", async (t) => {
  await fixture(async ({ root, discovered, node }) => {
    const output = [];
    t.mock.method(process.stdout, "write", (value) => {
      output.push(String(value));
      return true;
    });
    const restore = beginCliLogging({
      projectRoot: root,
      logPath: path.join(root, "logs"),
      logFormatFile: "json",
      logLevelFile: "trace",
      logLevel: "none",
      sendAnonymousUsageStats: false,
      useColorsFile: false,
    });
    try {
      const enabled = new TemplateRenderer({ discovered });
      assert.equal(enabled.render(node, "{{ log('details', info=true) }}{{ print('visible') }}").sql, "");
      const disabled = new TemplateRenderer({ discovered, runtimeFlags: { PRINT: false } });
      assert.equal(disabled.render(node, "{{ print('hidden') }}").sql, "");
      assert.ok(output.some((line) => line.includes("visible")));
      assert.ok(!output.some((line) => line.includes("hidden")));
      const logs = await readFile(path.join(root, "logs", "dbt.log"), "utf8");
      assert.match(logs, /details/);
      assert.match(logs, /visible/);
      assert.doesNotMatch(logs, /hidden/);
    } finally {
      restore();
      t.mock.restoreAll();
    }
  });
});

test("keeps SQL and descriptions as text while rendering native YAML settings", async () => {
  await fixture(({ root, discovered }) => {
    const yaml = new ProjectYamlRenderer({
      project: discovered.project,
      resourceProjects: discovered.resourceProjects,
      macroFiles: discovered.macroFiles,
      docs: discovered.docs,
    });
    const source = [
      "# {{ 42 }}",
      "{{ 'dynamic' }}: {{ [1, 2] | as_native }}",
      "enabled: {{ true | as_bool }}",
      "description: {{ 42 | as_number }}",
      "config:",
      "  pre_hook: {{ 42 | as_number }}",
      "metrics:",
      "  - filter: {{ 42 | as_number }}",
      "saved_queries:",
      "  - query_params:",
      "      where: {{ 42 | as_number }}",
      "label: 'value {{ 42 | as_number }}'",
    ].join("\n");
    const result = parse(yaml.renderSchema(source, path.join(root, "models/properties.yml"), "context_fixture"));
    assert.deepEqual(result, {
      dynamic: [1, 2],
      enabled: true,
      description: "42",
      config: { pre_hook: "42" },
      metrics: [{ filter: "42" }],
      saved_queries: [{ query_params: { where: "42" } }],
      label: "value 42",
    });
    assert.equal(yaml.renderSchema("broken: [{{ 42 }}", path.join(root, "models/properties.yml"), "context_fixture"), "\nbroken: [42");
  });
});

test("preserves native YAML values with anchors", async () => {
  await fixture(({ root, discovered }) => {
    const yaml = new ProjectYamlRenderer({
      project: discovered.project,
      resourceProjects: discovered.resourceProjects,
      macroFiles: discovered.macroFiles,
      docs: discovered.docs,
    });
    const rendered = yaml.renderSchema(
      "value: &value {{ [1, 2] | as_native }} # retained\ncopy: *value",
      path.join(root, "models/properties.yml"),
      "context_fixture",
    );
    assert.deepEqual(parse(rendered), { value: [1, 2], copy: [1, 2] });
    assert.match(rendered, /retained/);
    const separated = yaml.renderSchema("values:\n  - {{ 1 }}\n\n  - {{ 2 }}\n", path.join(root, "models/properties.yml"), "context_fixture");
    assert.deepEqual(parse(separated), { values: [1, 2] });
    assert.match(separated, /- 1\n\n\s*- 2/);
  });
});

test("renders YAML when all native expressions are in inactive branches", async () => {
  await fixture(({ root, discovered }) => {
    const yaml = new ProjectYamlRenderer({
      project: discovered.project,
      resourceProjects: discovered.resourceProjects,
      macroFiles: discovered.macroFiles,
      docs: discovered.docs,
    });
    const rendered = yaml.renderSchema(
      "{% if false %}hidden: {{ var('missing') }}{% endif %}\nname: visible\n",
      path.join(root, "models/properties.yml"),
      "context_fixture",
    );
    assert.deepEqual(parse(rendered), { name: "visible" });
  });
});

test("executes relation introspection and caches repeated adapter requests", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => '"' + name + '"',
      renderRelation: ({ database, schema, identifier }) => [database, schema, identifier].filter(Boolean).join("."),
      getRelationMetadata: async (relation) => {
        calls.push(["metadata", relation.identifier]);
        return { type: "table" };
      },
      getColumnsInRelation: async (relation) => {
        calls.push(["columns", relation.identifier]);
        return [{ name: "id", type: "INTEGER" }];
      },
      execute: async (sql) => {
        calls.push(["execute", sql]);
        return { columns: [], rows: [], rowCount: 0 };
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    const rendered = await renderer.renderExecuting(
      node,
      [
        "{% set rel = adapter.get_relation(none, 'main', 'orders') %}",
        "{% set cols = adapter.get_columns_in_relation(rel) %}",
        "{{ rel.type }}|{{ cols[0].name }}|{{ adapter.quote('id') }}",
      ].join("\n"),
    );
    assert.match(rendered.sql, /table\|id\|"id"/);
    assert.deepEqual(calls, [
      ["metadata", "orders"],
      ["columns", "orders"],
    ]);
    await renderer.commitOpenTransaction();
    await assert.rejects(new TemplateRenderer({ discovered }).renderExecuting(node), (error) => error.code === "RENDER_EXECUTION_REQUIRED");
    await assert.rejects(new TemplateRenderer({ discovered, execute: true }).renderExecuting(node), (error) => error.code === "ADAPTER_NOT_FOUND");
  });
});

test("loads relations and compares columns through the adapter context", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => '"' + name + '"',
      renderRelation: ({ identifier }) => identifier,
      getRelationMetadata: async ({ identifier }) => {
        calls.push("metadata:" + identifier);
        return { type: "table" };
      },
      getColumnsInRelation: async ({ identifier }) => {
        calls.push("columns:" + identifier);
        return identifier === "source"
          ? [
              { name: "id", type: "INTEGER" },
              { name: "status", type: "VARCHAR" },
            ]
          : [{ name: "id", type: "INTEGER" }];
      },
      dropSchema: async (schema) => calls.push("drop:" + schema),
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    const template = [
      "{% set source = api.Relation.create(none, 'main', 'source') %}",
      "{% set target = api.Relation.create(none, 'main', 'target') %}",
      "{% set loaded = load_relation(source) %}",
      "{{ loaded.type }}|{{ adapter.get_missing_columns(source, target) | map(attribute='name') | join(',') }}",
    ].join("\n");
    const result = await renderer.renderExecuting(node, template);
    assert.match(result.sql, /table\|status/);
    assert.ok(calls.includes("columns:source"));
    assert.ok(calls.includes("columns:target"));
    await renderer.renderExecuting(node, "{{ adapter.drop_schema('scratch') }}");
    assert.ok(calls.includes("drop:scratch"));
  });
});

test("renders collection and string filters with Python style defaults", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["[3, 1, 2] | sort | join(',')", "1,2,3"],
      ["[1, 2, 2, 3] | unique | join(',')", "1,2,3"],
      ["[1, 2, 3] | reverse | join(',')", "3,2,1"],
      ["[1, 2, 3] | slice(2) | first | join(',')", "1,2"],
      ["[1, 2, 3] | batch(2, 'x') | last | join(',')", "3,x"],
      ["[1, 2, 3] | sum", "6"],
      ["[3, 1, 2] | min", "1"],
      ["[3, 1, 2] | max", "3"],
      ["[1, 2, 3, 4] | select('even') | join(',')", "2,4"],
      ["[1, 2, 3, 4] | reject('even') | join(',')", "1,3"],
      ["[{'x': 1}, {'x': 2}] | selectattr('x', 'gt', 1) | map(attribute='x') | join(',')", "2"],
      ["[{'x': 1}, {'x': 2}] | rejectattr('x', 'equalto', 2) | map(attribute='x') | join(',')", "1"],
      ["{'b': 2, 'a': 1} | dictsort | map(attribute=0) | join(',')", "a,b"],
      ["{'a': 1, 'b': 2} | items | length", "2"],
      ["[1, 2, 3, 4] | slice_range(1, 3) | join(',')", "2,3"],
      ["'  Hello world  ' | trim | upper", "HELLO WORLD"],
      ["'hello WORLD' | title", "Hello World"],
      ["'a-b-c' | replace('-', ':', 1)", "a:b-c"],
      ["'one two' | wordcount", "2"],
      ["'a,b' | split(',') | join('|')", "a|b"],
      ["'hello world' | truncate(8, false, '…', 0)", "hello…"],
      ["'a.b' | regex_search('a[.]b')", "True"],
      ["'a1b2' | regex_replace('[0-9]', '_')", "a_b_"],
      ["'2.5' | float", "2.5"],
      ["'bad' | int(7)", "7"],
      ["3.14159 | round(2)", "3.14"],
      ["missing | default('fallback')", "fallback"],
      ["false | default('fallback', true)", "fallback"],
      ["[1] | pluralize", ""],
      ["[1, 2] | pluralize", "s"],
      ["'<b>Hello</b>' | striptags", "Hello"],
      ["'x' | center(3)", " x "],
      ["'a' ~ ('x=%s' | format(3))", "ax=3"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, "[{{ " + expression + " }}]").sql, "[" + expected + "]", expression);
    }
  });
});

test("preserves safe values and escapes them again only when forced", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    assert.equal(render("'<b>&' | safe"), "<b>&");
    assert.equal(render("'<b>&' | escape"), "&lt;b&gt;&amp;");
    assert.equal(render("'<b>&' | safe | escape"), "<b>&");
    assert.equal(render("'<b>&' | safe | forceescape"), "&lt;b&gt;&amp;");
    assert.equal(render("'<b>&' | safe | string | upper"), "<B>&");
    assert.equal(render("42 | string"), "42");
    assert.equal(render("[1] | is_list"), "True");
    assert.equal(render("'abc' | is_list"), "False");
    assert.equal(render("'  one  two  three  ' | split | join('|')"), "one|two|three");
    assert.equal(render("'a:b:c' | split(':', 0) | join('|')"), "a:b:c");
    for (const expression of ["'a' | split(3)", "'a' | split(':', 'bad')", "'a' | split(':', split='-')", "'a' | safe(1)"]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("runs statements with transaction boundaries and reuses results", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => '"' + name + '"',
      renderRelation: ({ identifier }) => identifier,
      execute: async (sql) => {
        calls.push(sql);
        return { columns: ["value"], rows: [[7]], rowCount: 1 };
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    const rendered = await renderer.renderExecuting(
      node,
      "{% call statement('main', fetch_result=true) %}select 7{% endcall %}\n{{ load_result('main').table.rows[0].value }}",
    );
    assert.equal(rendered.sql, "7");
    assert.deepEqual(calls, ["BEGIN TRANSACTION", "select 7"]);
    await renderer.commitOpenTransaction();
    assert.deepEqual(calls, ["BEGIN TRANSACTION", "select 7", "COMMIT"]);
  });
});

test("uses relation-specific transaction methods when rendering statements", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const record = (action) => async (relation) => calls.push([action, relation]);
    const adapter = {
      type: "duckdb",
      quote: (name) => `"${name}"`,
      renderRelation: ({ identifier }) => identifier,
      autoBeginTransactionsForRelation: (relation) => relation.identifier === node.alias,
      beginTransactionForRelation: record("begin"),
      commitTransactionForRelation: record("commit"),
      rollbackTransactionForRelation: record("rollback"),
      beginTransaction: async () => assert.fail("unexpected generic begin"),
      commitTransaction: async () => assert.fail("unexpected generic commit"),
      rollbackTransaction: async () => assert.fail("unexpected generic rollback"),
      execute: async (sql) => {
        calls.push(["query", sql]);
        return { columns: [], rows: [], rowCount: 0 };
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    await renderer.renderExecuting(
      node,
      "{% call statement('main') %}select 1{% endcall %}{{ adapter.commit() }}{{ adapter.begin() }}{{ adapter.rollback() }}",
    );
    const relation = { database: node.database ?? null, schema: node.schema || "main", identifier: node.alias };
    assert.deepEqual(calls, [
      ["begin", relation],
      ["query", "select 1"],
      ["commit", relation],
      ["begin", relation],
      ["rollback", relation],
    ]);
  });
});

test("writes scoped debug snapshots and redacts sensitive values", async () => {
  const previous = process.env.DBT_ENGINE_MACRO_DEBUGGING;
  try {
    await fixture(({ discovered, node }) => {
      const renderer = new TemplateRenderer({ discovered });
      const cycle = { label: "visible", password: "private-value" };
      cycle.self = cycle;
      const values = { payload: cycle, long_text: "x".repeat(2100), when: new Date("2025-01-01T00:00:00Z"), big: 12n };
      const source = "{% for item in ['scoped'] %}{{ debug() }}{% endfor %}";
      delete process.env.DBT_ENGINE_MACRO_DEBUGGING;
      assert.equal(renderer.render(node, source, values).sql, "");
      process.env.DBT_ENGINE_MACRO_DEBUGGING = "write";
      const sql = renderer.render(node, source, values).sql;
      assert.match(sql, /dbt debug context/);
      assert.doesNotMatch(sql, /private-value/);
      assert.match(sql, /\[Circular\]/);
      assert.match(sql, /truncated/);
      assert.match(sql, /2025-01-01T00:00:00.000Z/);
      assert.match(sql, /12n/);
      assert.match(sql, /"item": "scoped"/);
      const nested = renderer.render(node, "{% for item in ['nested'] %}{{ debug(dict(count=range(3) | list), [1, 2]) }}{% endfor %}").sql;
      assert.match(nested, /"item": "nested"/);
      const custom = renderer.render(node, "{{ debug(dict(count=range(3) | list), [1, 2]) }}", {
        debug: (...args) => JSON.stringify(args),
      }).sql;
      assert.equal(custom, '[{"count":[0,1,2]},[1,2]]');
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_MACRO_DEBUGGING;
    else process.env.DBT_ENGINE_MACRO_DEBUGGING = previous;
  }
});

test("serializes debug context safely across nested scopes", async () => {
  const previous = process.env.DBT_ENGINE_MACRO_DEBUGGING;
  try {
    await fixture(({ discovered, node }) => {
      let debug;
      const renderer = new TemplateRenderer({ discovered });
      renderer.render(node, "{{ capture(debug) }}", {
        capture: (callback) => {
          debug = callback;
          return "";
        },
      });
      assert.equal(typeof debug, "function");
      const cycle = { label: "visible", password: "private-value" };
      cycle.self = cycle;
      const context = {
        ctx: { cycle, long_text: "x".repeat(2100), when: new Date("2025-01-01T00:00:00Z"), big: 12n, token: "secret-value", terminator: "*/" },
      };
      const parent = { variables: { item: "outer" } };
      const frame = { parent, variables: { item: "inner" } };
      process.env.DBT_ENGINE_MACRO_DEBUGGING = "off";
      assert.equal(debug.call(context, { __dbt_debug_frame: frame }), "");
      process.env.DBT_ENGINE_MACRO_DEBUGGING = " WRITE ";
      const snapshot = debug.call(context, { __dbt_debug_frame: frame });
      assert.match(snapshot, /dbt debug context/);
      assert.doesNotMatch(snapshot, /private-value|secret-value/);
      assert.match(snapshot, /\[Circular\]/);
      assert.match(snapshot, /truncated/);
      assert.match(snapshot, /2025-01-01T00:00:00.000Z/);
      assert.match(snapshot, /12n/);
      assert.match(snapshot, /"item": "inner"/);
      assert.equal(snapshot.indexOf("*/"), snapshot.length - 2);
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_MACRO_DEBUGGING;
    else process.env.DBT_ENGINE_MACRO_DEBUGGING = previous;
  }
});

test("keeps debug snapshots usable when values or scopes cannot be inspected", async () => {
  const previous = process.env.DBT_ENGINE_MACRO_DEBUGGING;
  try {
    process.env.DBT_ENGINE_MACRO_DEBUGGING = "write";
    await fixture(({ discovered, node }) => {
      let debug;
      new TemplateRenderer({ discovered }).render(node, "{{ capture(debug) }}", {
        capture: (callback) => {
          debug = callback;
          return "";
        },
      });
      const context = {
        ctx: {
          get broken() {
            throw new Error("unavailable");
          },
          opaque: new Proxy(
            {},
            {
              ownKeys() {
                throw new Error("unavailable");
              },
            },
          ),
          secret: "hidden-value",
        },
      };
      const frame = { variables: { scope: "visible" } };
      frame.parent = frame;
      const snapshot = debug.call(context, { __dbt_debug_frame: frame });
      assert.match(snapshot, /\[unavailable\]/);
      assert.match(snapshot, /"scope": "visible"/);
      assert.doesNotMatch(snapshot, /hidden-value/);
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_MACRO_DEBUGGING;
    else process.env.DBT_ENGINE_MACRO_DEBUGGING = previous;
  }
});

test("serializes remaining debug value types and truncates oversized collections", async () => {
  const previous = process.env.DBT_ENGINE_MACRO_DEBUGGING;
  try {
    process.env.DBT_ENGINE_MACRO_DEBUGGING = "write";
    await fixture(({ discovered, node }) => {
      let debug;
      new TemplateRenderer({ discovered }).render(node, "{{ capture(debug) }}", {
        capture: (callback) => {
          debug = callback;
          return "";
        },
      });
      const values = {
        nil: null,
        yes: true,
        no: false,
        missing: undefined,
        infinity: Number.POSITIVE_INFINITY,
        negativeInfinity: Number.NEGATIVE_INFINITY,
        notANumber: Number.NaN,
        symbol: Symbol.for("snapshot-value"),
        callback: function inspectSnapshot() {},
        invalidDate: new Date(Number.NaN),
        nested: { child: { grandchild: { omitted: true } } },
        manyValues: Object.fromEntries(Array.from({ length: 101 }, (_value, index) => [`value_${index}`, index])),
        manyItems: Array.from({ length: 101 }, (_value, index) => index),
      };
      const snapshot = debug.call({ getVariables: () => values }, { __dbt_debug_frame: null });
      const json = JSON.parse(snapshot.slice("/* dbt debug context:\n".length, -2));
      assert.equal(json.nil, null);
      assert.equal(json.yes, true);
      assert.equal(json.no, false);
      assert.equal(json.missing, "[undefined]");
      assert.equal(json.infinity, "Infinity");
      assert.equal(json.negativeInfinity, "-Infinity");
      assert.equal(json.notANumber, "NaN");
      assert.equal(json.symbol, "Symbol(snapshot-value)");
      assert.equal(json.callback, "[Function inspectSnapshot]");
      assert.equal(json.invalidDate, "[Invalid Date]");
      assert.equal(json.nested.child.grandchild, "[Object]");
      assert.equal(json.manyValues.__truncated_keys__, 1);
      assert.equal(json.manyItems.length, 100);
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_MACRO_DEBUGGING;
    else process.env.DBT_ENGINE_MACRO_DEBUGGING = previous;
  }
});

test("limits the total number of values in debug snapshots", async () => {
  const previous = process.env.DBT_ENGINE_MACRO_DEBUGGING;
  try {
    process.env.DBT_ENGINE_MACRO_DEBUGGING = "write";
    await fixture(({ discovered, node }) => {
      let debug;
      new TemplateRenderer({ discovered }).render(node, "{{ capture(debug) }}", {
        capture: (callback) => {
          debug = callback;
          return "";
        },
      });
      const values = Array.from({ length: 80 }, () => Array.from({ length: 80 }, (_, index) => index));
      const snapshot = debug.call({ ctx: { values, token: "private-value" } });
      const json = JSON.parse(snapshot.slice("/* dbt debug context:\n".length, -2));
      assert.equal(json.values[0][0], 0);
      assert.equal(json.values.findLast(Array.isArray).at(-1), "[truncated]");
      assert.equal(json.values.at(-1), "[truncated]");
      assert.equal(json.token, "*****");
      assert.doesNotMatch(snapshot, /private-value/);
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_MACRO_DEBUGGING;
    else process.env.DBT_ENGINE_MACRO_DEBUGGING = previous;
  }
});

test("transforms query result tables with selection, grouping, renaming, and joins", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => '"' + name + '"',
      renderRelation: ({ identifier }) => identifier,
      execute: async (sql) => {
        calls.push(sql);
        return sql === "left"
          ? {
              columns: ["id", "status"],
              columnTypes: ["INTEGER", "VARCHAR"],
              rows: [
                [1, "open"],
                [2, "closed"],
                [1, "open"],
              ],
              rowCount: 3,
            }
          : {
              columns: ["id", "label"],
              columnTypes: ["INTEGER", "VARCHAR"],
              rows: [
                [1, "A"],
                [3, "B"],
              ],
              rowCount: 2,
            };
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let tables;
    await renderer.renderExecuting(node, "{{ capture(run_query('left'), run_query('right')) }}", {
      capture: (left, right) => {
        tables = { l: left, r: right };
        return "";
      },
    });
    assert.deepEqual(
      tables.l.columns.items().map(([name]) => name),
      ["id", "status"],
    );
    assert.deepEqual(tables.l.columns.status.values(), ["open", "closed", "open"]);
    assert.deepEqual(tables.l.columns.missing.values(), []);
    assert.deepEqual(tables.l.columns.missing.values_without_nulls(), []);
    const rendered = renderer.render(
      node,
      [
        "{{ l.num_rows() }}|{{ l.num_columns() }}|{{ l.column_types() | join(',') }}",
        "{{ l.select(['status']).rows[0][0] }}|{{ l.limit(1).num_rows() }}|{{ l.distinct().num_rows() }}",
        "{{ l.group_by('status').open.num_rows() }}|{{ l.group_by('status').keys() | join(',') }}",
        "{{ l.group_by('status').values() | length }}|{{ l.group_by('status').items() | length }}|{{ l.group_by('status').is_empty() }}",
        "{{ l.rename(column_names={'status': 'State Name'}, slug_columns=true).column_names | join(',') }}",
        "{{ l.get_column('status').values_without_nulls() | join(',') }}|{{ l.index_of_value_in_column(2, 0) }}",
        "{{ l.count_occurrences_of_value_in_column(1, 0) }}",
        "{% set joined = l.join(r, left_key='id', right_key='id', full_outer=true) %}",
        "{{ joined.column_names | join(',') }}|{{ joined.num_rows() }}|{{ joined.rows[3].label }}",
      ].join("\n"),
      tables,
    );
    assert.match(rendered.sql, /3\|2\|INTEGER,VARCHAR/);
    assert.match(rendered.sql, /open\|1\|2/);
    assert.match(rendered.sql, /2\|open,closed/);
    assert.match(rendered.sql, /2\|2\|False/);
    assert.match(rendered.sql, /id,state_name/);
    assert.match(rendered.sql, /open,closed,open\|1/);
    assert.match(rendered.sql, /id,status,id2,label\|4\|B/);
    assert.deepEqual(calls, ["left", "right"]);

    for (const [expression, message] of [
      ["l.limit(-1)", /non-negative integer/],
      ["l.group_by('missing')", /column/],
      ["l.rename(slug_columns='yes')", /booleans/],
      ["l.join(r, left_key='id', inner=true, full_outer=true)", /both/],
      ["l.join(r, left_key='id', require_match=true)", /match every left row/],
    ]) {
      await assert.rejects(async () => renderer.render(node, "{{ " + expression + " }}", tables), message);
    }
  });
});

test("prints query result tables with row and column limits", async (t) => {
  await fixture(async ({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      execute: async () => ({
        columns: ["id", "long_label", "date"],
        rows: [
          [12, "abcdefgh", new Date("2025-01-01T00:00:00Z")],
          [null, "second", null],
          [undefined, "third", null],
        ],
        rowCount: 3,
      }),
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let table;
    await renderer.renderExecuting(node, "{{ capture(run_query('select data')) }}", {
      capture(value) {
        table = value;
        return "";
      },
    });
    const output = [];
    const write = t.mock.method(process.stdout, "write", (chunk) => {
      output.push(String(chunk));
      return true;
    });
    try {
      assert.equal(renderer.render(node, "{{ table.print_table(max_rows=1, max_columns=2, max_column_width=5) }}", { table }).sql, "");
      assert.equal(renderer.render(node, "{{ table.print_table(max_rows=3, max_columns=2) }}", { table }).sql, "");
      for (const expression of [
        "table.print_table(max_rows=-1)",
        "table.print_table(max_columns=1.5)",
        "table.print_table(max_column_width='wide')",
        "table.print_table(1, 2, 3, 4, 5, 6, 7)",
        "table.print_table(unknown=1)",
      ]) {
        assert.throws(() => renderer.render(node, "{{ " + expression + " }}", { table }), { code: "TEMPLATE_RENDER_ERROR" });
      }
    } finally {
      write.mock.restore();
    }
    assert.match(output.join(""), /\|/);
    assert.match(output.join(""), /\.\.\./);
    assert.match(output.join(""), /second/);
    assert.match(output.join(""), /third/);
  });
});

test("handles query result names, grouping options, joins, and invalid arguments", async () => {
  await fixture(async ({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      execute: async (sql) =>
        sql === "left"
          ? {
              columns: ["id", "label"],
              rows: [
                [1, "open"],
                [2, null],
                [1, "open"],
              ],
              rowCount: 3,
            }
          : {
              columns: ["id", "label"],
              rows: [
                [1, "paid"],
                [3, "new"],
              ],
              rowCount: 2,
            },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let tables;
    await renderer.renderExecuting(node, "{{ capture(run_query('left'), run_query('right')) }}", {
      capture: (l, r) => {
        tables = { l, r };
        return "";
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}", tables).sql;
    assert.equal(
      render(
        "l.rename(column_names=['The Red Apple', 'Café &amp; Tea'], slug_columns=true, separator='-', stopwords=['the'], allow_unicode=true).column_names | join(',')",
      ),
      "red-apple,café-tea",
    );
    assert.equal(
      render(
        "l.rename(column_names=['Alpha Beta Gamma', 'Alpha Beta Gamma'], slug_columns=true, max_length=7, word_boundary=true, save_order=true).column_names | join(',')",
      ),
      "alpha,alpha_2",
    );
    assert.equal(
      render(
        "l.rename(column_names=['A/B', 'C/D'], slug_columns=true, replacements=[['/', ' ']], regex_pattern='[0-9]+', decimal=false, hexadecimal=false, entities=false).column_names | join(',')",
      ),
      "a_b,c_d",
    );
    for (const [options, expected] of [
      ["", "a_a_b_z"],
      [", entities=false", "a_amp_a_b_z"],
      [", decimal=false", "a_65_b_z"],
      [", hexadecimal=false", "a_a_x42_z"],
    ]) {
      assert.equal(
        render(`l.rename(column_names=['A &amp; &#65; &#x42; Z'], slug_columns=true${options}).column_names | join(',')`),
        expected + ",label",
        options,
      );
    }
    assert.equal(
      render("l.rename(row_names=['First Row', 'Second Row', 'Third Row'], slug_rows=true).row_names | join(',')"),
      "first_row,second_row,third_row",
    );
    assert.equal(render("l.group_by('label', key_name='status').keys() | join(',')"), "open,None");
    assert.equal(render("l.distinct(key=['id']).num_rows()"), "2");
    assert.equal(render("l.join(r, left_key='id', right_key='id', inner=true).num_rows()"), "2");
    assert.equal(render("l.join(r, full_outer=true).num_rows()"), "3");
    assert.equal(render("l.join(r, inner=true).num_rows()"), "2");
    assert.equal(render("l.join(r).rows[2][2] | default('null', true)"), "null");
    assert.equal(render("l.join(r, left_key='id', inner=true).num_rows()"), "2");
    assert.equal(render("l.join(r, left_key='id', full_outer=true).num_rows()"), "4");
    assert.equal(render("l.join(r, left_key='id', columns=['label']).column_names | join(',')"), "id,label,label2");
    for (const expression of [
      "l.rename(slug_columns=true, max_length='bad')",
      "l.rename(slug_columns=true, replacements=[['bad']])",
      "l.rename(slug_columns=true, regex_pattern='[')",
      "l.rename(slug_columns=true, unknown=true)",
      "l.group_by('id', key_name=42)",
      "l.join(r, left_key=['id'], right_key=['id', 'label'])",
      "l.join(r, left_key='missing')",
      "l.join(r, require_match=true)",
      "l.join(r, inner='yes')",
      "l.join(r, unexpected=true)",
      "l.join('invalid')",
      "l.select([1])",
    ])
      assert.throws(() => render(expression), undefined, expression);
  });
});

test("joins query results with duplicate keys and preserves missing values", async () => {
  await fixture(async ({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      execute: async (sql) =>
        sql === "left"
          ? {
              columns: ["id", "name"],
              columnTypes: ["integer", "text"],
              rows: [
                [1, "A"],
                [2, "B"],
                [null, "C"],
              ],
              rowCount: 3,
            }
          : {
              columns: ["key", "name"],
              columnTypes: ["integer", "text"],
              rows: [
                [1, "X"],
                [1, "Y"],
                [3, "Z"],
                [null, "N"],
              ],
              rowCount: 4,
            },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let left;
    let right;
    await renderer.renderExecuting(node, "{{ capture(run_query('left'), run_query('right')) }}", {
      capture: (first, second) => {
        left = first;
        right = second;
        return "";
      },
    });
    const options = (values) => ({ __keywords: true, ...values });
    const joined = left.join(right, options({ left_key: "id", right_key: "key", full_outer: true }));
    assert.deepEqual(joined.column_names, ["id", "name", "key", "name2"]);
    assert.deepEqual(
      joined.rows.map((row) => [...row]),
      [
        [1, "A", 1, "X"],
        [1, "A", 1, "Y"],
        [2, "B", null, null],
        [null, "C", null, "N"],
        [null, null, 3, "Z"],
      ],
    );
    assert.deepEqual(joined.column_types(), ["integer", "text", "integer", "text"]);
    const selected = left.join(right, options({ left_key: "id", right_key: "key", columns: ["name"] }));
    assert.deepEqual(selected.column_names, ["id", "name", "name2"]);
    assert.equal(left.index_of_value_in_column("C", -1), 2);
    assert.equal(left.index_of_value_in_column("absent", 0), null);
    assert.equal(left.index_of_value_in_column("A", -3), null);
    assert.equal(left.count_occurrences_of_value_in_column("A", -1), 1);
    assert.equal(left.count_occurrences_of_value_in_column("A", 1.5), 0);
    assert.throws(() => left.join(right, options({ left_key: "id", right_key: "key", require_match: true })), {
      code: "QUERY_RESULT_JOIN_MATCH_REQUIRED",
    });
    assert.throws(() => left.join(right, options({ require_match: true })), { code: "QUERY_RESULT_JOIN_MATCH_REQUIRED" });
    assert.throws(() => left.join(right, options({ left_key: "id", right_key: "missing" })), { code: "INVALID_QUERY_RESULT_COLUMNS" });
  });
});

test("validates query result slug options and truncates names at word boundaries", async () => {
  await fixture(async ({ discovered, node }) => {
    const adapter = { type: "duckdb", execute: async () => ({ columns: ["name", "other"], rows: [["value", "other"]], rowCount: 1 }) };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let table;
    await renderer.renderExecuting(node, "{{ capture(run_query('select name')) }}", {
      capture: (value) => {
        table = value;
        return "";
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}", { table }).sql;
    assert.equal(
      render(
        "table.rename(column_names=['Longword a b', 'Longword a b'], slug_columns=true, max_length=3, word_boundary=true, save_order=false).column_names | join(',')",
      ),
      "a_b,a_b_2",
    );
    assert.equal(
      render(
        "table.rename(column_names=['A/B', 'A/B'], slug_columns=true, separator='-', lowercase=false, replacements=[['/', ' ']]).column_names | join(',')",
      ),
      "A-B,A-B-2",
    );
    assert.equal(
      render(
        "table.rename(column_names=['Longword a b', 'short'], slug_columns=true, max_length=3, word_boundary=true, save_order=true).column_names | join(',')",
      ),
      "lon,sho",
    );
    assert.equal(render("table.rename(column_names=['Alpha Beta Gamma', 'red blue'], slug_columns=true, max_length=3).column_names | join(',')"), "alp,red");
    assert.equal(
      render("table.rename(column_names=['alpha beta gamma', 'red blue'], slug_columns=true, max_length=8, separator='--').column_names | join(',')"),
      "alpha--b,red--blu",
    );
    assert.equal(
      render("table.rename(column_names=['ééé test', 'other'], slug_columns=true, allow_unicode=true, max_length=2).column_names | join(',')"),
      "éé,ot",
    );
    assert.equal(render("table.rename(slug_columns=true, max_length=30).column_names | join(',')"), "name,other");
    assert.equal(
      render("table.rename(column_names=['alpha beta', 'red blue'], slug_columns=true, max_length=8, replacements=[['-', '--']]).column_names | join(',')"),
      "alpha__b,red__blu",
    );
    assert.equal(
      render(
        "table.rename(column_names=['alpha beta', 'red blue'], slug_columns=true, max_length=8, word_boundary=true, replacements=[['-', '--']]).column_names | join(',')",
      ),
      "alpha,red_blue",
    );
    assert.deepEqual(
      table.rename({
        __keywords: true,
        column_names: new Map([
          ["name", true],
          ["other", new Date("2025-01-01T00:00:00Z")],
        ]),
      }).column_names,
      ["True", "2025-01-01T00:00:00.000Z"],
    );
    for (const option of [
      "separator=1",
      "lowercase=1",
      "allow_unicode=1",
      "entities=1",
      "decimal=1",
      "hexadecimal=1",
      "word_boundary=1",
      "save_order=1",
      "stopwords=[1]",
      "replacements=[['a', 1]]",
      "regex_pattern=1",
      "max_length=1.5",
      "regex_pattern='['",
    ]) {
      assert.throws(() => render("table.rename(slug_columns=true, " + option + ")"), /Table.rename/, option);
    }
  });
});

test("runs adapter actions once and refreshes relation metadata after changes", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    let exists = true;
    const adapter = {
      type: "duckdb",
      quote: (name) => '"' + name + '"',
      renderRelation: ({ identifier }) => identifier,
      getRelationMetadata: async ({ identifier }) => {
        calls.push("metadata:" + identifier);
        return exists ? { type: "table" } : null;
      },
      getColumnsInRelation: async ({ identifier }) => {
        calls.push("columns:" + identifier);
        return [{ name: "id", type: "INTEGER" }];
      },
      createSchema: async (schema) => calls.push("create:" + schema),
      dropRelation: async ({ identifier }) => {
        calls.push("drop:" + identifier);
        exists = false;
      },
      renameRelation: async (from, to) => calls.push("rename:" + from.identifier + ":" + to.identifier),
      expandTargetColumnTypes: async (from, to) => calls.push("expand:" + from.identifier + ":" + to.identifier),
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    const rendered = await renderer.renderExecuting(
      node,
      [
        "{% set a = api.Relation.create(none, 'main', 'a') %}",
        "{% set b = api.Relation.create(none, 'main', 'b') %}",
        "{{ adapter.create_schema('main') }}",
        "{{ adapter.rename_relation(a, b) }}",
        "{{ adapter.expand_target_column_types(a, b) }}",
        "{% set before = adapter.get_relation(a) %}",
        "{{ adapter.get_columns_in_relation(a)[0].name }}",
        "{{ adapter.drop_relation(a) }}",
        "{{ adapter.get_relation(a) is none }}",
      ].join("\n"),
    );
    assert.match(rendered.sql, /id/);
    assert.match(rendered.sql, /True$/);
    assert.equal(calls.filter((call) => call === "create:main").length, 1);
    assert.equal(calls.filter((call) => call === "rename:a:b").length, 1);
    assert.equal(calls.filter((call) => call === "expand:a:b").length, 1);
    assert.equal(calls.filter((call) => call === "drop:a").length, 1);
    assert.ok(calls.filter((call) => call === "metadata:a").length >= 2);
  });
});

test("validates adapter action inputs and accepts schema mappings", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => name,
      renderRelation: ({ identifier }) => identifier,
      createSchema: async (schema) => calls.push("create:" + schema),
      dropSchema: async (schema) => calls.push("drop:" + schema),
      dropRelation: async () => calls.push("drop-relation"),
      renameRelation: async () => calls.push("rename"),
      expandTargetColumnTypes: async () => calls.push("expand"),
    };
    const actions = [
      "{{ adapter.create_schema({'schema': 'staging'}) }}",
      "{{ adapter.drop_schema({'schema': 'archive'}) }}",
      "{{ adapter.create_schema(none) }}{{ adapter.drop_schema('') }}",
      "{{ adapter.drop_relation(none) }}{{ adapter.rename_relation(none, none) }}",
      "{{ adapter.expand_target_column_types(none, none) }}",
      "{{ adapter.cache_dropped(none) }}{{ adapter.cache_renamed(none, none) }}",
      "{{ adapter.get_relation(none, none, none) is none }}",
    ].join("");
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    assert.equal((await renderer.renderExecuting(node, actions)).sql, "True");
    assert.deepEqual(calls, ["create:staging", "drop:archive"]);
    const offline = new TemplateRenderer({ discovered, execute: false });
    assert.equal(offline.render(node, actions).sql, "True");
    const symbolic = offline.render(node, "{{ adapter.get_relation(none, 'main', 'orders').identifier }}").sql;
    assert.equal(symbolic, "orders");
  });
});

test("shares relation metadata across renderers and invalidates cached entries", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const cache = { metadata: new Map(), columns: new Map(), metadataCachedAt: new Map(), columnsCachedAt: new Map() };
    const adapter = {
      type: "duckdb",
      quote: (value) => value,
      renderRelation: ({ identifier }) => identifier,
      getRelationMetadata: async ({ identifier }) => {
        calls.push("metadata:" + identifier);
        return identifier === "missing" ? null : { type: "table" };
      },
      getColumnsInRelation: async ({ identifier }) => {
        calls.push("columns:" + identifier);
        return [{ name: "id", type: "INTEGER" }];
      },
    };
    const options = { discovered, adapter, relationCache: cache, execute: true };
    const source = [
      "{% set rel = api.Relation.create(none, 'main', 'orders') %}",
      "{{ adapter.get_relation(rel).type }}|{{ adapter.get_columns_in_table('main', 'orders')[0].name }}",
      "|{{ adapter.already_exists('main', 'missing') }}|{{ adapter.render_relation(rel) }}",
    ].join("\n");
    for (let index = 0; index < 2; index++) {
      const rendered = await new TemplateRenderer(options).renderExecuting(node, source);
      assert.match(rendered.sql, /table\|id\s*\|False\|orders/);
    }
    assert.deepEqual(calls.sort(), ["columns:orders", "metadata:missing", "metadata:orders"]);
    assert.equal(cache.metadataCachedAt.size, 2);
    assert.equal(cache.columnsCachedAt.size, 1);
    await new TemplateRenderer(options).renderExecuting(node, "{% set a = api.Relation.create(none, 'main', 'orders') %}{{ adapter.cache_dropped(a) }}");
    assert.equal(cache.metadata.size, 1);
    assert.equal(cache.columns.size, 0);
    assert.equal(cache.columnsCachedAt.size, 0);
    await new TemplateRenderer(options).renderExecuting(
      node,
      "{% set a = api.Relation.create(none, 'main', 'missing') %}{% set b = api.Relation.create(none, 'main', 'other') %}{{ adapter.cache_renamed(a, b) }}",
    );
    assert.equal(cache.metadata.size, 0);
    assert.equal(cache.metadataCachedAt.size, 0);
  });
});

test("invalidates shared relation metadata after DDL from queries and statements", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const cache = { metadata: new Map(), columns: new Map(), metadataCachedAt: new Map(), columnsCachedAt: new Map() };
    const adapter = {
      type: "duckdb",
      quote: (value) => value,
      getRelationMetadata: async () => {
        calls.push("metadata");
        return { type: "table" };
      },
      getColumnsInRelation: async () => {
        calls.push("columns");
        return [{ name: "id", type: "INTEGER" }];
      },
      execute: async (sql) => {
        calls.push(sql);
        return { columns: [], rows: [], rowCount: 0 };
      },
    };
    const options = { discovered, adapter, relationCache: cache, execute: true };
    const inspect = async () => {
      const rendered = await new TemplateRenderer(options).renderExecuting(
        node,
        "{% set r = api.Relation.create(none, 'main', 'orders') %}{{ adapter.get_relation(r).type }}|{{ adapter.get_columns_in_relation(r)[0].name }}",
      );
      assert.equal(rendered.sql, "table|id");
    };
    await inspect();
    await new TemplateRenderer(options).renderExecuting(node, "{% do run_query('select 1') %}");
    assert.equal(cache.metadata.size, 1);
    assert.equal(cache.columns.size, 1);
    for (const template of [
      "{% do run_query('alter table orders add column status varchar') %}",
      "{% call statement('ddl', auto_begin=false) %}drop table orders{% endcall %}",
    ]) {
      await new TemplateRenderer(options).renderExecuting(node, template);
      assert.deepEqual([cache.metadata.size, cache.columns.size, cache.metadataCachedAt.size, cache.columnsCachedAt.size], [0, 0, 0, 0]);
      await inspect();
    }
    assert.equal(calls.filter((call) => call === "metadata").length, 3);
    assert.equal(calls.filter((call) => call === "columns").length, 3);
    assert.ok(calls.includes("drop table orders"));
  });
});

test("renders symbolic introspection and reports disabled compile queries", async () => {
  await fixture(({ discovered, node }) => {
    const source = [
      "{% set rel = api.Relation.create(none, 'main', 'orders') %}",
      "{{ adapter.get_relation(rel).identifier }}|{{ adapter.get_columns_in_relation(rel)[0].name }}",
      "|{{ run_query('select 1').column_names[0] }}",
    ].join("\n");
    const symbolic = new TemplateRenderer({ discovered, symbolicIntrospection: true }).render(node, source);
    assert.match(symbolic.sql, /orders\|your_columns\s*\|your_column/);
    const offline = new TemplateRenderer({ discovered });
    assert.equal(offline.render(node, "{{ run_query('select 1') is none }}").sql, "True");
    const disabled = new TemplateRenderer({ discovered, execute: true, which: "compile", runtimeFlags: { INTROSPECT: false } });
    assert.throws(() => disabled.render(node, "{{ run_query('select 1') }}"), {
      code: "TEMPLATE_RENDER_ERROR",
      message: /introspection is disabled/,
    });
  });
});

test("resolves local and deferred SQL functions and tracks their dependencies", async () => {
  await fixture(async ({ root }) => {
    await mkdir(path.join(root, "functions"));
    await writeFile(path.join(root, "functions", "double_value.sql"), "x * 2");
    await writeFile(
      path.join(root, "functions", "functions.yml"),
      "version: 2\nfunctions:\n  - name: double_value\n    arguments:\n      - name: x\n        data_type: INTEGER\n    returns:\n      data_type: INTEGER\n",
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const node = discovered.nodes.find((entry) => entry.name === "report");
    const fn = discovered.nodes.find((entry) => entry.name === "double_value");
    assert.ok(fn);
    const deferredRelations = new Map([
      [fn.uniqueId, { type: "function", name: "double_value", packageName: "context_fixture", relation: { identifier: "old" }, relationName: "prod.fn" }],
      ["function.other.remote", { type: "function", name: "remote", packageName: "other", relation: { identifier: "remote" }, relationName: "prod.remote" }],
    ]);
    const source = "{{ function('double_value', 'context_fixture') }}";
    const local = new TemplateRenderer({ discovered }).render(node, source);
    assert.match(local.sql, /double_value/);
    assert.deepEqual(local.functionRefs, [["double_value", "context_fixture"]]);
    assert.ok(node.dependsOn.includes(fn.uniqueId));
    const repeated = new TemplateRenderer({ discovered }).render(node, `${source} ${source} {{ source('raw', 'orders') }} {{ source('raw', 'orders') }}`);
    assert.deepEqual(repeated.functionRefs, [["double_value", "context_fixture"]]);
    assert.deepEqual(repeated.sources, [["raw", "orders"]]);
    assert.equal(node.dependsOn.filter((id) => id === fn.uniqueId).length, 1);
    assert.equal(node.dependsOn.filter((id) => id === "source.context_fixture.raw.orders").length, 1);
    const deferred = new TemplateRenderer({ discovered, defer: true, deferredRelations });
    assert.equal(deferred.render(node, source).sql, "prod.fn");
    assert.equal(deferred.render(node, "{{ function('remote', 'other') }}").sql, "prod.remote");
    const selected = new TemplateRenderer({ discovered, defer: true, deferredRelations, deferSelectedIds: new Set([fn.uniqueId]) });
    assert.match(selected.render(node, source).sql, /double_value/);
    assert.throws(() => deferred.render(node, "{{ function('unknown') }}"), /was not found/);
    assert.throws(() => deferred.render(node, "{{ function(none) }}"), /requires a function name/);
  });
});

test("renders empty and sampled references with their SQL aliases", async () => {
  await fixture(({ discovered, node }) => {
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    orders.config.eventTime = "ordered_at";
    const source = "select o.* from {{ ref('orders') }} as o where o.id > 0";
    const empty = new TemplateRenderer({ discovered, empty: true }).render(node, source);
    assert.match(empty.sql, /SELECT \* FROM .*orders.* WHERE FALSE LIMIT 0/);

    discovered.project.config.raw.flags = { use_v2_empty_sql_rewrite: true };
    const rewritten = new TemplateRenderer({ discovered, empty: true }).render(node, source);
    assert.match(rewritten.sql, /LIMIT 0\) as o where o.id > 0/);
    assert.doesNotMatch(rewritten.sql, /__dbt_empty_alias/);
    const unaliased = new TemplateRenderer({ discovered, empty: true }).render(node, "select * from {{ ref('orders') }}");
    assert.match(unaliased.sql, /AS "orders"$/);

    const sampled = new TemplateRenderer({
      discovered,
      sample: { eventTimeStart: "2025-01-01", eventTimeEnd: "2025-02-01" },
      microbatch: { id: "batch", index: 0, total: 1, eventTime: "ordered_at", eventTimeStart: "2025-01-05", eventTimeEnd: "2025-01-06" },
    }).render(node, source);
    assert.match(sampled.sql, /"ordered_at" >= '2025-01-01'/);
    assert.match(sampled.sql, /"ordered_at" < '2025-01-06'/);
  });
});

test("keeps sampled references available to queries while rendering empty SQL", async () => {
  await fixture(async ({ discovered, node }) => {
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    orders.config.eventTime = "ordered_at";
    const source = [
      "{% set query %}select * from {{ ref('orders') }}{% endset %}",
      "{% set result = run_query(query) %}{{ result.rows[0].value }}",
      "{{ query }}",
    ].join("\n");
    for (const rewrite of [false, true]) {
      discovered.project.config.raw.flags = { use_v2_empty_sql_rewrite: rewrite };
      const queries = [];
      const adapter = {
        type: "duckdb",
        quote: (identifier) => `"${identifier}"`,
        renderRelation: ({ schema, identifier }) => `"${schema}"."${identifier}"`,
        execute: async (sql) => {
          queries.push(sql);
          return { columns: ["value"], rows: [[7]], rowCount: 1 };
        },
      };
      const renderer = new TemplateRenderer({
        discovered,
        adapter,
        execute: true,
        empty: true,
        sample: { eventTimeStart: "2025-01-01", eventTimeEnd: "2025-02-01" },
        microbatch: { id: "batch", index: 0, total: 1, eventTime: "ordered_at", eventTimeStart: "2025-01-05", eventTimeEnd: "2025-01-06" },
      });
      const rendered = await renderer.renderExecuting(node, source);
      assert.equal(queries.length, 1);
      assert.match(queries[0], /"ordered_at" >= '2025-01-01'/);
      assert.match(queries[0], /"ordered_at" < '2025-01-06'/);
      assert.doesNotMatch(queries[0], /LIMIT 0|__dbt_empty_/);
      assert.match(rendered.sql, /^7\n/);
      assert.match(rendered.sql, /LIMIT 0/);
      assert.doesNotMatch(rendered.sql, /__dbt_empty_/);
    }
  });
});

test("preserves explicit microbatch time zones and defaults missing zones to UTC", async () => {
  await fixture(({ discovered, node }) => {
    for (const [start, expected] of [
      ["2025-01-05 03:00:00", "2025-01-05T03:00:00+00:00"],
      ["2025-01-05T03:00:00Z", "2025-01-05T03:00:00+00:00"],
      ["2025-01-05T03:00:00+03:00", "2025-01-05T03:00:00+03:00"],
    ]) {
      const renderer = new TemplateRenderer({
        discovered,
        microbatch: {
          id: "batch",
          index: 0,
          total: 1,
          eventTime: "ordered_at",
          eventTimeStart: start,
          eventTimeEnd: "2025-01-06T03:00:00Z",
        },
      });
      assert.equal(renderer.render(node, "{{ model.batch.event_time_start.isoformat() }}").sql, expected);
    }
  });
});

test("resolves explicit and latest model versions and records their dependencies", async () => {
  await fixture(({ discovered, node }) => {
    const original = discovered.nodes.find((entry) => entry.name === "orders");
    const first = { ...original, uniqueId: "model.context_fixture.orders.v1", alias: "orders_v1", version: 1, latestVersion: 2 };
    const second = { ...original, uniqueId: "model.context_fixture.orders.v2", alias: "orders_v2", version: 2, latestVersion: 2 };
    discovered.nodes.splice(discovered.nodes.indexOf(original), 1, first, second);
    const renderer = new TemplateRenderer({ discovered });
    const result = renderer.render(node, "{{ ref('orders', version=1) }} | {{ ref('context_fixture', 'orders', v=2) }} | {{ ref('orders') }}");
    assert.match(result.sql, /orders_v1.*orders_v2.*orders_v2/);
    assert.deepEqual(result.refs, [["orders", undefined, 1], ["orders", "context_fixture", 2], ["orders"]]);
    assert.deepEqual(node.dependsOn, [first.uniqueId, second.uniqueId]);
    assert.throws(() => renderer.render(node, "{{ ref('orders', version=99) }}"), /unknown version 99/);
    assert.throws(() => renderer.render(node, "{{ ref('orders', version=true) }}"), /must be a string or number/);
    assert.throws(() => renderer.render(node, "{{ ref() }}"), /requires a model name/);
  });
});

test("uses ingestion time for BigQuery partitioned references", async () => {
  await fixture(({ discovered, node }) => {
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    orders.adapter = "bigquery";
    orders.config.eventTime = "created_at";
    orders.config.partitionBy = { field: "CREATED_AT", time_ingestion_partitioning: true };
    const renderer = new TemplateRenderer({
      discovered,
      sample: { eventTimeStart: "2025-01-01", eventTimeEnd: "2025-02-01" },
    });
    const result = renderer.render(node, "select * from {{ ref('orders') }}");
    assert.match(result.sql, /_PARTITIONTIME.*>= '2025-01-01'/);
    assert.doesNotMatch(result.sql, /created_at/);
    orders.config.partitionBy.time_ingestion_partitioning = false;
    assert.match(renderer.render(node, "select * from {{ ref('orders') }}").sql, /created_at.*>= '2025-01-01'/);
  });
});

test("converts numeric values and prefixed strings through Jinja filters", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      [true, "1"],
      [false, "0"],
      [null, "missing"],
      [12n, "12"],
      [NaN, "missing"],
      ["0b101", "5"],
      ["0o17", "15"],
      ["0x2a", "42"],
      ["-12.9", "-12"],
      ["not a number", "missing"],
      [{ value: 1 }, "missing"],
    ];
    for (const [value, expected] of cases) {
      assert.equal(renderer.render(node, "{{ value | int(default='missing', base=0) }}", { value }).sql, expected);
    }
    for (const value of [Infinity, -Infinity]) {
      assert.throws(() => renderer.render(node, "{{ value | int(default=99) }}", { value }), { code: "TEMPLATE_RENDER_ERROR" });
    }
    assert.equal(renderer.render(node, "{{ value | int(base=16) }}", { value: "ff" }).sql, "255");
    for (const [value, base, expected] of [
      ["12", 1, "12"],
      ["ff", 37, "missing"],
      ["12", "16", "12"],
      ["ff", null, "missing"],
      [12, 1, "12"],
      [true, "16", "1"],
    ]) {
      assert.equal(renderer.render(node, "{{ value | int(default='missing', base=base) }}", { value, base }).sql, expected);
    }
  });
});

test("renders Jinja collection filters with options and missing attributes", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["['b','A','a'] | sort | join(',')", "A,a,b"],
      ["[{'x':2,'y':1},{'x':1,'y':2},{'x':1,'y':1}] | sort(attribute='x,y') | map(attribute='y') | join(',')", "1,2,1"],
      ["['a','B','c'] | sort(reverse=true) | join(',')", "c,B,a"],
      ["[{'x':'b'},{'x':'A'},{'x':'a'}] | groupby('x') | map(attribute=0) | join(',')", "A,b"],
      ["[{'x':2},{}, {'x':1}] | groupby('x', 0) | map(attribute=0) | join(',')", "0,1,2"],
      ["{'a':3,'b':1,'c':2} | dictsort(by='value', reverse=true) | map(attribute=0) | join(',')", "a,c,b"],
      ["[{'n':2},{'n':3}] | sum(attribute='n', start=4)", "9"],
      ["[1,2,3,4,5] | batch(2, 'x') | last | join(',')", "5,x"],
      ["[1,2,3,4,5] | slice(3, 'x') | last | join(',')", "5,x"],
      ["['a','A','b'] | unique | join(',')", "a,b"],
      ["[{'x':1},{'x':1},{'x':2}] | unique(attribute='x') | map(attribute='x') | join(',')", "1,2"],
      ["[{'x':1},{}] | map(attribute='x', default='missing') | join(',')", "1,missing"],
      ["['a','bb'] | map('length') | join(',')", "1,2"],
      ["[0,1,2,3] | select('divisibleby', 2) | join(',')", "0,2"],
      ["[{'x':1},{'x':2}] | rejectattr('x', 'eq', 1) | map(attribute='x') | join(',')", "2"],
      ["[3,1,2] | min", "1"],
      ["['a','B'] | max", "B"],
      ["{'a':1,'b':2} | items | map(attribute=0) | join(',')", "a,b"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, "[{{ " + expression + " }}]").sql, "[" + expected + "]", expression);
    }
  });
});

test("renders string, numeric and serialization filters with explicit options", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["'ab' | replace('', '-', 2)", "-a-b"],
      ["'one two three' | truncate(8, true, '~', 0)", "one two~"],
      ["'a\\nb' | indent(2, true)", "  a\n  b"],
      ["'  abc  ' | trim", "abc"],
      ["'hello WORLD' | capitalize", "Hello world"],
      ["'AbC' | lower", "abc"],
      ["'abc' | upper", "ABC"],
      ["'a b' | urlencode", "a%20b"],
      ["'a,b,c' | split(',', 1) | join('|')", "a|b,c"],
      ["'a\\nb' | lines | join('|')", "a|b"],
      ["1234 | filesizeformat", "1.2 kB"],
      ["1024 | filesizeformat(true)", "1.0 KiB"],
      ["1 | filesizeformat", "1 Byte"],
      ["12 | filesizeformat", "12 Bytes"],
      ["'ff' | int(0, 16)", "255"],
      ["-2 | abs", "2"],
      ["3.141 | round(1, 'ceil')", "3.2"],
      ["'hello world' | wordwrap(5) | replace('\\n', '|')", "hello|world"],
      ["'one two three' | wordcount", "3"],
      ["{'title':'a&b'} | xmlattr", ' title="a&amp;b"'],
      ["{'x': [1, true]} | tojson", '{"x": [1, true]}'],
      ["'2024-02-29' | dateformat(format='short', tz='UTC')", "2024-02-29"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, "[{{ " + expression + " }}]").sql, "[" + expected + "]", expression);
    }
  });
});

test("renders Jinja namespaces, dictionaries, ranges and cycling helpers", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["{% set ns = namespace(total=0) %}{% for x in [1,2,3] %}{% set ns.total = ns.total + x %}{% endfor %}{{ ns.total }}", "6"],
      ["{{ dict([['a',1],['b',2]], c=3) | dictsort | map(attribute=0) | join(',') }}", "a,b,c"],
      ["{{ dict.fromkeys(['a','b'], 7) | sum(attribute='missing', start=1) }}", undefined],
      ["{{ dict.fromkeys(['a','b'], 7).a }}", "7"],
      ["{{ range(5, 0, -2) | join(',') }}", "5,3,1"],
      ["{% set c = cycler('a','b') %}{{ c.current }}{{ c.next() }}{{ c.next() }}{{ c.current }}{% do c.reset() %}{{ c.next() }}", "aabaa"],
      ["{% set sep = joiner('|') %}{{ sep() }}a{{ sep() }}b{{ sep() }}c", "a|b|c"],
    ];
    for (const [source, expected] of cases) {
      if (expected === undefined)
        assert.throws(
          () => renderer.render(node, source),
          (error) => error.code === "TEMPLATE_RENDER_ERROR",
        );
      else assert.equal(renderer.render(node, source).sql, expected, source);
    }
    for (const expression of ["namespace(1)", "dict(1)", "dict.fromkeys()", "range()", "range(1, 4, 0)", "cycler()"]) {
      assert.throws(
        () => renderer.render(node, "{{ " + expression + " }}"),
        (error) => error.code === "TEMPLATE_RENDER_ERROR",
        expression,
      );
    }
  });
});

test("reports invalid Jinja filter arguments with template context", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const expressions = [
      "[1,2] | sort(attribute=[])",
      "[1,2] | groupby()",
      "{'a':1} | dictsort(by='other')",
      "['x'] | sum",
      "[1] | batch(0)",
      "[1] | slice(0)",
      "'abc' | truncate(-1)",
      "'abc' | replace('a')",
      "'abc' | indent(-1)",
      "'abc' | wordwrap(0)",
      "'abc' | filesizeformat('x', 'y')",
      "{'bad key':1} | xmlattr",
      "[1] | select('unknown_test')",
      "[1] | unique(attribute=[])",
    ];
    for (const expression of expressions) {
      assert.throws(
        () => renderer.render(node, "{{ " + expression + " }}"),
        (error) => error.code === "TEMPLATE_RENDER_ERROR",
        expression,
      );
    }
  });
});

test("formats Jinja values and links while preserving punctuation", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (source) => renderer.render(node, source).sql;
    assert.equal(render("{{ {'b': [true, none, 1], 'a': 'hello'} | pprint }}"), "{'a': 'hello', 'b': [True, None, 1]}");
    assert.equal(render("{{ ['a', 'b', 'c'] | pprint }}"), "['a', 'b', 'c']");
    assert.match(render("{{ ['a very long value that takes up space', 'another very long value that takes up space'] | pprint }}"), /\n/);
    assert.equal(
      render("{{ '(https://example.com/a(b)). user@example.com mailto:hello@example.com' | urlize(nofollow=true, target='_blank') }}"),
      '(<a href="https://example.com/a(b)" rel="nofollow noopener" target="_blank">https://example.com/a(b)</a>). <a href="mailto:user@example.com">user@example.com</a> <a href="mailto:hello@example.com">hello@example.com</a>',
    );
    assert.equal(render("{{ 'www.example.com' | urlize(8) }}"), '<a href="https://www.example.com" rel="noopener">www.exam...</a>');
    assert.equal(render("{{ 'ftp://example.test' | urlize(extra_schemes=['ftp://']) }}"), '<a href="ftp://example.test" rel="noopener">ftp://example.test</a>');
    for (const expression of ["'text' | urlize('bad')", "'text' | urlize(extra_schemes=['bad'])"]) {
      assert.throws(() => render("{{ " + expression + " }}"), { code: "TEMPLATE_RENDER_ERROR" });
    }
  });
});

test("pretty prints native values, byte arrays and recursive collections", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cycle = [];
    cycle.push(cycle);
    const values = {
      mapping: new Map([
        ["z", 2],
        ["a", 1],
      ]),
      emptySet: new Set(),
      values: new Set(["z", "a"]),
      bytes: Uint8Array.from([0, 15, 255]),
      cycle,
      date: new Date("2025-01-01T00:00:00Z"),
      special: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, 12n],
      escaped: "a'\"\\\n\r\t\b\f\v\u0001",
    };
    const render = (name) => renderer.render(node, `{{ ${name} | pprint }}`, values).sql;
    assert.equal(render("mapping"), "{'a': 1, 'z': 2}");
    assert.equal(render("emptySet"), "set()");
    assert.equal(render("values"), "{'a', 'z'}");
    assert.equal(render("bytes"), "bytes.fromhex('00 0f ff')");
    assert.equal(render("cycle"), "[...]");
    assert.match(render("date"), /datetime\.datetime\.fromisoformat/);
    assert.equal(render("special"), "[nan, inf, -inf, -0.0, 12]");
    assert.match(render("escaped"), /\\x01/);
  });
});

test("renders multiline Jinja string literals and Python booleans", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    assert.equal(renderer.render(node, '{{ "first\nsecond" }}').sql, "first\nsecond");
    assert.equal(renderer.render(node, '{{ "first\\\nsecond" }}').sql, "firstsecond");
    assert.equal(renderer.render(node, "{{ [True, False, None] | pprint }}").sql, "[True, False, None]");
  });
});

test("evaluates Jinja type, comparison, membership, and truth tests", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["true is boolean", true],
      ["1 is boolean", false],
      ["true is true", true],
      ["false is false", true],
      ["none is none", true],
      ["missing is undefined", true],
      ["1 is defined", true],
      ["2 is integer", true],
      ["2.5 is float", true],
      ["2 is number", true],
      ["'a' is string", true],
      ["{} is mapping", true],
      ["[] is sequence", true],
      ["'abc' is iterable", true],
      ["4 is even", true],
      ["-3 is odd", true],
      ["6 is divisibleby(3)", true],
      ["6 is divisibleby(0)", false],
      ["2 is equalto(2)", true],
      ["2 is ne(3)", true],
      ["3 is greaterthan(2)", true],
      ["3 is ge(3)", true],
      ["2 is lessthan(3)", true],
      ["2 is le(2)", true],
      ["none is sameas(none)", true],
      ["'a' is in('abc')", true],
      ["1 is in([1,2])", true],
      ["'a' is in({'a':1})", true],
      ["'abc' is lower", true],
      ["'ABC' is upper", true],
      ["'a1' is upper", false],
      ["[] is falsy", true],
      ["[1] is truthy", true],
      ["'upper' is filter", true],
      ["'missing_filter' is filter", false],
      ["'odd' is test", true],
      ["'missing_test' is test", false],
      ["'plain' is escaped", false],
      ["1 is callable", false],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}").sql, jinjaTextExpected(expected), expression);
    }
  });
});

test("compares native values and collections in Jinja tests", async () => {
  await fixture(({ discovered, node }) => {
    const leftCycle = { value: 1 };
    const rightCycle = { value: 1 };
    leftCycle.self = leftCycle;
    rightCycle.self = rightCycle;
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        low: 1n,
        high: 2n,
        infinity: Number.POSITIVE_INFINITY,
        nan: Number.NaN,
        early: new Date("2025-01-01T00:00:00Z"),
        late: new Date("2025-01-02T00:00:00Z"),
        firstMap: new Map([["x", [1, 2]]]),
        secondMap: new Map([["x", [1, 2]]]),
        firstSet: new Set([1, 2]),
        secondSet: new Set([2, 1]),
        bytes: new Uint8Array([1, 2, 3]),
        leftCycle,
        rightCycle,
      },
    });
    for (const [expression, expected] of [
      ["low is lt(high)", true],
      ["low is lt(1.5)", true],
      ["1.5 is gt(low)", true],
      ["high is lt(infinity)", true],
      ["early is lt(late)", true],
      ["[1, 2] is lt([1, 3])", true],
      ["[1] is lt([1, 2])", true],
      ["firstMap is equalto(secondMap)", true],
      ["firstSet is equalto(secondSet)", true],
      ["leftCycle is equalto(rightCycle)", true],
      ["bytes | length", 3],
      ["firstMap | length", 1],
      ["firstSet | length", 2],
    ]) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}").sql, jinjaTextExpected(expected), expression);
    }
    assert.throws(() => renderer.render(node, "{{ low is lt(nan) }}"), /NaN/);
    assert.throws(() => renderer.render(node, "{{ low is lt('x') }}"), /comparable types/);
  });
});

test("filters native collections and exposes graph mapping methods", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        values: [null, 1, null, 2],
        allowedSet: new Set(["open", "paid"]),
        allowedMap: new Map([["open", 1]]),
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    assert.equal(render("values | select('none') | length"), "2");
    assert.equal(render("values | reject('none') | join(',')"), "1,2");
    assert.equal(render("'open' is in(allowedSet)"), "True");
    assert.equal(render("'closed' is in(allowedMap)"), "False");
    assert.equal(render("'open' is in(allowedMap)"), "True");
    assert.equal(render("graph.nodes.keys() | length"), String(Object.keys(buildManifest(discovered).nodes).length));
    assert.equal(render("graph.nodes.values() | length"), render("graph.nodes.items() | length"));
    assert.equal(render("missing | list | length"), "0");
  });
});

test("formats positional and named values with numeric precision and padding", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["'%04d' | format(23)", "0023"],
      ["'%-6s!' | format('abc')", "abc   !"],
      ["'%#x %#X %#o' | format(31, 31, 9)", "0x1f 0X1F 0o11"],
      ["'%d %i %u' | format(3.9, -3.9, 4)", "3 -3 4"],
      ["'%.2f %.2F' | format(1.234, 2.5)", "1.23 2.50"],
      ["'%.2e %.2E' | format(12, 12)", "1.20e+1 1.20E+1"],
      ["'%.3g %.3G' | format(12.345, 12.345)", "12.3 12.3"],
      ["'%c %r %%' | format(65, 'abc')", 'A "abc" %'],
      ["'%(name)s:%(count)03d' | format({'name':'item', 'count':7})", "item:007"],
      ["'%(name)s' | format(name='item')", "item"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}").sql, expected, expression);
    }
    for (const expression of ["'%s %s' | format('one')", "'%(missing)s' | format({})", "1 | format('x')"]) {
      assert.throws(() => renderer.render(node, "{{ " + expression + " }}"), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("wraps paragraphs with custom separators and word break settings", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["'alpha beta gamma' | wordwrap(6, wrapstring='|')", "alpha|beta|gamma"],
      ["'abcdefgh' | wordwrap(3, false, '|')", "abcdefgh"],
      ["'abc-defgh' | wordwrap(5, true, '|', true)", "abc-|defgh"],
      ["'abc-defgh' | wordwrap(5, true, '|', false)", "abc-d|efgh"],
      ["'a\\n\\nb' | wordwrap(width=5, wrapstring='|')", "a||b"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}").sql, expected, expression);
    }
    for (const expression of ["'a' | wordwrap(2, true, '|', true, 1)", "'a' | wordwrap(unrecognized=true)", "'a' | wordwrap(1.5)"]) {
      assert.throws(() => renderer.render(node, "{{ " + expression + " }}"), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("handles default, split, and numeric filter edge cases", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["missing | default(default_value='fallback')", "fallback"],
      ["false | default(other='fallback', use_default=true)", "fallback"],
      ["false | default('fallback', false)", "False"],
      ["'  one   two three  ' | split | join('|')", "one|two|three"],
      ["'a::b::c' | split('::', 1) | join('|')", "a|b::c"],
      ["'a,b' | split(',', 0) | join('|')", "a,b"],
      ["'a,b,' | split(',') | join('|')", "a|b|"],
      ["'   ' | split | length", "0"],
      ["'0xff' | int(base=0)", "255"],
      ["'-101' | int(base=2)", "-5"],
      ["'12.9' | int", "12"],
      ["none | int(7)", "7"],
      ["true | int", "1"],
      ["'1.25e2' | float", "125"],
      ["'1' | int(base=1)", "1"],
      ["'bad' | float(9)", "9"],
      ["-1.25 | round(1, 'floor')", "-1.3"],
      ["2 | pluralize(' item', ' items')", " items"],
      ["[1] | pluralize(' item', ' items')", " item"],
      ["{'a b':'x/y', 'z':true} | urlencode", "a+b=x%2Fy&z=True"],
    ];
    for (const [expression, expected] of cases) {
      assert.equal(renderer.render(node, "[{{ " + expression + " }}]").sql, "[" + expected + "]", expression);
    }
    for (const expression of [
      "missing | default('a', default_value='b')",
      "false | default(boolean=true, use_default=true)",
      "false | default('a', true, boolean=true)",
      "'a,b' | split(',', split=';')",
      "'a,b' | split(maxsplits=1.5)",
      "'a,b' | split(3)",
      "'1' | int(0, 10, 3)",
      "1 | round(method='unknown')",
      "1.5 | pluralize",
    ]) {
      assert.throws(() => renderer.render(node, "{{ " + expression + " }}"), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("preserves large integer sums and formats attributes and blank lines", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: { integers: [9007199254740993n, 2n], mixed: [2, 9007199254740993n], rows: [{ score: 3 }, { score: 1 }] },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    assert.equal(render("integers | sum"), "9007199254740995");
    assert.equal(render("mixed | sum"), "9007199254740995");
    assert.equal(render("(rows | min(attribute='score')).score"), "1");
    assert.equal(render("(rows | max(attribute='score')).score"), "3");
    assert.equal(render("rows | join(delimiter=':', attribute='score')"), "3:1");
    assert.equal(render("'a\\n\\nb' | indent('> ', first=true, blank=true)"), "> a\n> \n> b");
    for (const expression of [
      "rows | sum(attribute=[])",
      "rows | sum(start='bad')",
      "rows | sum(unknown=true)",
      "rows | join(',', delimiter=':')",
      "rows | join(attribute=[])",
      "'text' | indent(-1)",
      "'text' | indent(unknown=true)",
      "rows | min(attribute=[])",
    ]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("renders Jinja utility globals, attributes, and native conversions", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (source) => renderer.render(node, source).sql;
    assert.equal(render("{{ randrange(2, 3) }}|{{ ['only'] | random }}"), "2|only");
    assert.equal(render("{{ lipsum(0) }}"), "");
    assert.match(render("{{ lipsum(1, min=1, max=2, html=true) }}"), /^<p>[A-Z][a-z]*(?: [a-z]+)*\.<\/p>/);
    assert.equal(render("{% set ns = namespace(x=3) %}{{ ns | attr('x') }}|{{ {'x': 3} | attr('x') | default('missing') }}"), "3|missing");
    assert.equal(render("{{ '{\"x\": 4}' | fromjson | tojson }}"), '{"x": 4}');
    assert.equal(render("{{ 'False' | as_bool }}|{{ '12' | as_number }}|{{ 42 | as_text }}"), "False|12|42");
    assert.equal(render("{{ 'value {} and {}'.format('a', 'b') }}"), "value a and b");
    assert.equal(render("{% set d = {'a': 1} %}{% do d.update({'b': 2}) %}{{ d.b }}"), "2");
    for (const expression of ["randrange()", "randrange(1, 1)", "lipsum(-1)", "[] | random"]) {
      assert.throws(() => render("{{ " + expression + " }}"), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("exposes Jinja mapping methods, iterators, and filter aliases", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (source) => renderer.render(node, source).sql;
    assert.equal(render("{{ graph.nodes.keys() | length }}|{{ graph.nodes.values() | length }}|{{ graph.nodes.items() | length }}"), "2|2|2");
    assert.equal(render("{% set c = cycler('a', 'b') %}{{ c.__next__() }}{{ c.__next__() }}{{ c.current }}"), "aba");
    assert.equal(render("{% set j = joiner('|') %}{{ j.sep }}{{ j() }}{{ j.used }}{{ j() }}"), "|True|");
    for (const [expression, expected] of [
      ["[1,2] | count", "2"],
      ["none | bool", "False"],
      ["[1] | is_list", "True"],
      ["none | d('fallback')", "None"],
      ["missing | d('fallback')", "fallback"],
      ["'42' | as_native", "42"],
      ["'2025-01-01' | as_datetime | string", new Date("2025-01-01").toString()],
      ["'abc' | hash", "abc"],
      ["'abc' | regex_search('B', 'i')", "True"],
      ["'aba' | regex_replace('a', 'x')", "xbx"],
      ["[1,2,3] | slice_range(1, 3) | join(',')", "2,3"],
    ])
      assert.equal(render(`{{ ${expression} }}`), expected, expression);
  });
});

test("formats mapped values and updates joiner state in template contexts", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const mapped = new Map([["status", "open"]]);
    mapped.set("self", mapped);
    const values = new Set(["open", "paid"]);
    const change = (joiner) => {
      joiner.sep = "/";
      joiner.used = false;
      return "";
    };
    const sql = renderer.render(
      node,
      "{{ mapped | string }}|{{ values | string }}|{% set j = joiner(',') %}{{ j() }}a{{ j() }}b{{ change(j) }}{{ j() }}c{{ j() }}d",
      { mapped, values, change },
    ).sql;
    assert.equal(sql, "{'status': 'open', 'self': ...}|{'open', 'paid'}|a,bc/d");
  });
});

test("validates values against allowed Jinja choices", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, `{{ ${expression} }}`).sql;
    assert.equal(render("validation.any[['table', 'view']]('table')"), "True");
    assert.equal(render("validation.any['table']('table')"), "True");
    assert.equal(render("validation.any[42]('table')"), "True");
    assert.equal(render("validation.any[missing]('table')"), "True");
    assert.equal(render("validation.any[['table', missing]]('view')"), "True");
    assert.throws(() => render("validation.any[['table', 'view']]('incremental')"), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("exposes runtime results, serialization and adapter transactions to templates", async (t) => {
  await fixture(async ({ discovered, node }) => {
    const actions = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => `"${name}"`,
      renderRelation: ({ identifier }) => identifier,
      beginTransaction: async () => actions.push("begin"),
      commitTransaction: async () => actions.push("commit"),
      rollbackTransaction: async () => actions.push("rollback"),
    };
    node.config.materialized = "incremental";
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true, incrementalModels: new Set([node.uniqueId]) });
    const source = [
      "{{ adapter.begin() }}{{ adapter.commit() }}{{ adapter.begin() }}{{ adapter.rollback() }}",
      "{{ adapter['dispatch']('example') }}|{{ is_incremental() }}|{{ now() | int > 0 }}",
      "{{ store_result('example', {'code': 200}, {'rows': [1, 2]}) }}{{ load_result('example').response.code }}",
      "{{ tojson({'x': 1}) }}|{{ fromjson('invalid', default='fallback') }}|{{ fromyaml('x: 2').x }}",
      "{{ toyaml({'x': 3}) | trim }}",
    ].join("\n");
    const rendered = await renderer.renderExecuting(node, source);
    assert.deepEqual(actions, ["begin", "commit", "begin", "rollback"]);
    assert.match(rendered.sql, /example\|True\|True/);
    assert.match(rendered.sql, /200/);
    assert.match(rendered.sql, /\{"x":1\}\|fallback\|2/);
    assert.match(rendered.sql, /x: 3/);
    const warnings = [];
    t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
    assert.equal(renderer.render(node, "{{ exceptions.warn('example warning') }}").sql, "");
    assert.ok(warnings.some((warning) => warning.includes("example warning")));
  });
});

test("renders collection globals and filtered test relations", async (t) => {
  await fixture(({ discovered, node }) => {
    let renderer = new TemplateRenderer({ discovered });
    const render = (source) => renderer.render(node, source).sql;
    assert.equal(render("{{ zip([1,2], ['a']) | first | join(',') }}"), "1,a");
    assert.equal(render("{{ zip_strict([1,2], ['a']) | length }}"), "1");
    assert.equal(render("{{ zip_strict() | length }}"), "0");
    t.mock.method(console, "warn", () => {});
    const previous = setDbtWarningPolicy({ warnError: false });
    try {
      assert.equal(render("{{ return(7) }}"), "7");
    } finally {
      setDbtWarningPolicy(previous);
    }
    assert.equal(render("{{ zip() | length }}|{{ set_strict([1,1,2]) | join(',') }}"), "0|1,2");
    assert.equal(render("{{ zip(none, default='fallback') }}"), "fallback");
    assert.equal(render("{{ get_where_subquery('main.orders') }}"), "main.orders");
    assert.equal(render("{{ get_where_subquery(this) }}"), render("{{ this }}"));
    node.config.where = "status = 'open'";
    node.unrenderedConfig = { ...node.unrenderedConfig, where: node.config.where };
    renderer = new TemplateRenderer({ discovered });
    assert.equal(render("{{ get_where_subquery('main.orders') }}"), "(select * from main.orders where status = 'open') dbt_subquery");
    node.testType = "generic";
    node.testConfigOverrides = { where: "" };
    assert.equal(render("{{ get_where_subquery('main.orders') }}"), "main.orders");
    node.testConfigOverrides = { where: 42 };
    assert.throws(() => render("{{ get_where_subquery('main.orders') }}"), { code: "TEMPLATE_RENDER_ERROR" });
    assert.throws(() => render("{{ get_where_subquery(none) }}"), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("uses project naming macros and validates their return values", async (t) => {
  t.mock.method(console, "warn", () => {});
  await fixture(async ({ root }) => {
    const macros = path.join(root, "macros");
    await mkdir(macros);
    const macroFile = path.join(macros, "names.sql");
    const load = async () => {
      const discovered = await discoverProject(await loadProject(root), { partialParse: false });
      return { discovered, node: discovered.nodes.find((entry) => entry.name === "report") };
    };
    await writeFile(
      macroFile,
      [
        "{% macro generate_schema_name(custom_schema_name, node) %}{{ return('custom_' ~ (custom_schema_name or node.name)) }}{% endmacro %}",
        "{% macro generate_latest_version_pointer_alias(custom_alias_name, node) %}{{ custom_alias_name or node.name ~ '_latest' }}{% endmacro %}",
        "{% macro get_incremental_custom_sql(arg_dict) %}select 1{% endmacro %}",
      ].join("\n"),
    );
    let { discovered, node } = await load();
    let renderer = new TemplateRenderer({ discovered });
    assert.equal(renderer.renderSchemaName(node, "finance", "main"), "custom_finance");
    assert.equal(renderer.renderSchemaName(node, undefined, "main"), "custom_report");
    assert.equal(renderer.renderLatestVersionPointerAlias(node), "report_latest");
    assert.equal(renderer.renderLatestVersionPointerAlias(node, "chosen"), "chosen");
    assert.equal(renderer.incrementalStrategyMacroName(node, "custom"), "get_incremental_custom_sql");
    assert.equal(renderer.incrementalStrategyMacroName(node, "bad-name"), undefined);
    assert.equal(renderer.incrementalStrategyMacroName(node, "missing"), undefined);

    for (const [value, strict, expected] of [
      ["none", false, "main"],
      ["none", true, "GENERATE_SCHEMA_NAME_NULL"],
      ["''", false, "INVALID_GENERATED_SCHEMA"],
    ]) {
      await writeFile(macroFile, "{% macro generate_schema_name(custom_schema_name, node) %}{{ return(" + value + ") }}{% endmacro %}");
      ({ discovered, node } = await load());
      if (strict) discovered.project.config.raw.flags = { require_valid_schema_from_generate_schema_name: true };
      renderer = new TemplateRenderer({ discovered });
      if (expected === "main") assert.equal(renderer.renderSchemaName(node, "finance", "main"), expected);
      else
        assert.throws(
          () => renderer.renderSchemaName(node, "finance", "main"),
          (error) => error.code === expected,
        );
    }
  });
});

test("dispatches macros by adapter and configured namespace order", async () => {
  await fixture(async ({ root }) => {
    await mkdir(path.join(root, "macros"));
    await writeFile(
      path.join(root, "macros", "dispatch.sql"),
      [
        "{% macro duckdb__example() %}duckdb{% endmacro %}",
        "{% macro default__example() %}default{% endmacro %}",
        "{% macro default__fallback() %}fallback{% endmacro %}",
        "{% macro plain() %}plain{% endmacro %}",
      ].join("\n"),
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    discovered.project.config.dispatch = [{ macroNamespace: "analytics", searchOrder: ["context_fixture"] }];
    const node = discovered.nodes.find((entry) => entry.name === "report");
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb" } });
    for (const [expression, expected] of [
      ["adapter.dispatch('example')()", "duckdb"],
      ["adapter.dispatch('example', 'analytics')()", "duckdb"],
      ["adapter.dispatch('fallback', macro_namespace='analytics')()", "fallback"],
      ["adapter.dispatch('plain')()", "plain"],
    ]) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}").sql, expected, expression);
    }
    assert.throws(() => renderer.render(node, "{{ adapter.dispatch('missing', 'analytics')() }}"), { code: "MACRO_DISPATCH_NOT_FOUND" });
    assert.doesNotThrow(() => renderer.render(node, "{{ adapter.dispatch('generate_schema_name', 'dbt')() }}"));
  });
});

test("uses dispatched schema names and project overrides for version aliases", async () => {
  await fixture(async ({ root }) => {
    await mkdir(path.join(root, "macros"));
    await writeFile(
      path.join(root, "macros", "names.sql"),
      [
        "{% macro duckdb__generate_schema_name(custom, node) %}{{ return('tenant_' ~ (custom or node.name)) }}{% endmacro %}",
        "{% macro generate_latest_version_pointer_alias(custom, node) %}{{ (custom or node.name) ~ '_latest' }}{% endmacro %}",
      ].join("\n"),
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const node = discovered.nodes.find((entry) => entry.name === "report");
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb" } });
    const previousConfig = node.unrenderedConfig;
    assert.equal(renderer.renderSchemaName(node, "finance", "main"), "tenant_finance");
    assert.equal(renderer.renderSchemaName(node, null, "main"), "tenant_report");
    assert.equal(node.unrenderedConfig, previousConfig);
    assert.equal(renderer.renderLatestVersionPointerAlias(node, "orders"), "orders_latest");
    assert.equal(renderer.renderLatestVersionPointerAlias(node), "report_latest");
  });
});

test("renders top-level returns and restores missing schema configuration", async (t) => {
  t.mock.method(console, "warn", () => {});
  await fixture(async ({ root }) => {
    await mkdir(path.join(root, "macros"));
    const macroFile = path.join(root, "macros", "names.sql");
    for (const [body, expected] of [
      ["{{ return('custom_' ~ custom) }}", "custom_finance"],
      ["{{ exceptions.raise_compiler_error('schema failed') }}", "TEMPLATE_RENDER_ERROR"],
    ]) {
      await writeFile(macroFile, `{% macro generate_schema_name(custom, node) %}${body}{% endmacro %}`);
      const discovered = await discoverProject(await loadProject(root), { partialParse: false });
      const node = discovered.nodes.find((entry) => entry.name === "report");
      delete node.unrenderedConfig;
      const renderer = new TemplateRenderer({ discovered });
      assert.equal(renderer.render(node, "{{ return(7) }}").sql, "7");
      if (expected === "custom_finance") assert.equal(renderer.renderSchemaName(node, "finance", "main"), expected);
      else assert.throws(() => renderer.renderSchemaName(node, "finance", "main"), { code: expected });
      assert.equal(Object.hasOwn(node, "unrenderedConfig"), false);
    }
  });
});

test("honors configured dispatch order when generating schemas", async () => {
  await fixture(({ discovered, node, root }) => {
    for (const [packageName, schema] of [
      ["first_package", "first"],
      ["second_package", "second"],
    ]) {
      discovered.macroFiles.push({
        packageName,
        source: `{% macro duckdb__generate_schema_name(custom, node) %}${schema}_{{ custom }}{% endmacro %}`,
        absolutePath: path.join(root, packageName, "schema.sql"),
        relativePath: "schema.sql",
        projectRoot: root,
      });
    }
    discovered.project.config.dispatch = [
      { macroNamespace: "other", searchOrder: ["first_package"] },
      { macroNamespace: "dbt", searchOrder: ["second_package", "first_package"] },
    ];
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb" } });
    assert.equal(renderer.renderSchemaName(node, "finance", "main"), "second_finance");
  });
});

test("resolves unqualified macros from another installed package", async () => {
  await fixture(({ discovered, node, root }) => {
    for (const [packageName, source] of [
      ["library", "{% macro greeting() %}hello{% endmacro %}"],
      ["consumer", "{% macro welcome() %}{{ greeting() }}{% endmacro %}"],
    ]) {
      discovered.macroFiles.push({
        packageName,
        source,
        absolutePath: path.join(root, packageName, "macros.sql"),
        relativePath: "macros.sql",
        projectRoot: root,
      });
    }
    const renderer = new TemplateRenderer({ discovered });
    const consumer = { ...node, packageName: "consumer" };
    assert.equal(renderer.render(consumer, "{{ welcome() }}|{{ greeting() }}|{{ library.greeting() }}").sql, "hello|hello|hello");
  });
});

test("warns once when a macro return is nested in an expression", async (t) => {
  await fixture(({ discovered, node }) => {
    const warnings = [];
    t.mock.method(console, "warn", (message) => warnings.push(message));
    const previous = setDbtWarningPolicy({ warnError: false });
    try {
      const renderer = new TemplateRenderer({ discovered });
      const topLevel = "{% macro value() %}{{ return(7) }}{% endmacro %}{{ value() }}";
      const nested = "{% macro value() %}{{ return(7) + 1 }}{% endmacro %}{{ value() }}";
      assert.equal(renderer.render(node, topLevel).sql, "7");
      assert.equal(warnings.length, 0);
      assert.equal(renderer.render(node, nested).sql, "7");
      assert.equal(renderer.render(node, nested).sql, "7");
      assert.equal(warnings.filter((message) => message.includes("JinjaTopLevelReturn")).length, 1);
    } finally {
      setDbtWarningPolicy(previous);
    }
  });
});

test("applies default naming and BigQuery catalog qualification", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    assert.equal(renderer.renderSchemaName(node, "  finance ", "main"), "main_finance");
    assert.equal(renderer.renderSchemaName(node, " ", "main"), "main");
    assert.equal(renderer.renderLatestVersionPointerAlias(node, " custom "), "custom");
    node.config.lakehouse_catalog = " lake ";
    const bigquery = new TemplateRenderer({ discovered, profile: { adapterType: "bigquery" } });
    assert.equal(bigquery.renderSchemaName(node, "finance", "main"), "lake.main_finance");
  });
});

test("resolves relation types, quoting overrides, and ephemeral references", async () => {
  await fixture(({ discovered, node }) => {
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "snowflake", schema: "analytics" } });
    const render = (source) => renderer.render(node, source).sql;
    for (const [materialized, expected] of [
      ["table", "table"],
      ["view", "view"],
      ["table_function", "view"],
      ["materialized_view", "materialized_view"],
      ["dictionary", "dictionary"],
      ["streaming_table", "streaming_table"],
      ["metric_view", "metric_view"],
    ]) {
      orders.config.materialized = materialized;
      assert.equal(render("{{ ref('orders').type }}"), expected, materialized);
    }
    orders.config.materialized = "ephemeral";
    assert.match(render("{{ ref('orders') }}"), /__dbt__cte__orders/);
    orders.config.materialized = "table";
    orders.database = "Warehouse";
    orders.schema = "Sales";
    orders.alias = "Orders";
    orders.config.quoting = { database: true, schema: false, identifier: true };
    assert.equal(render("{{ ref('orders') }}"), '"Warehouse".Sales."Orders"');
    orders.config.quoting = { database: false, schema: true, identifier: false };
    assert.equal(render("{{ ref('orders') }}"), 'Warehouse."Sales".Orders');
  });
});

test("resolves package references and reports unavailable versions and packages", async () => {
  await fixture(({ discovered, node }) => {
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    const other = { ...orders, packageName: "vendor", uniqueId: "model.vendor.orders", alias: "vendor_orders" };
    discovered.nodes.push(other);
    const renderer = new TemplateRenderer({ discovered });
    const rendered = renderer.render(node, "{{ ref('vendor', 'orders') }} | {{ ref('orders') }} | {{ ref('vendor', 'orders') }}");
    assert.match(rendered.sql, /vendor_orders.*orders.*vendor_orders/);
    assert.deepEqual(rendered.refs, [["orders", "vendor"], ["orders"]]);
    assert.ok(node.dependsOn.includes(other.uniqueId));
    assert.ok(node.dependsOn.includes(orders.uniqueId));
    assert.throws(() => renderer.render(node, "{{ ref('missing_package', 'orders') }}"), /unknown model missing_package\.orders/);
    discovered.nodes.splice(discovered.nodes.indexOf(other), 1);
    orders.version = 1;
    orders.latestVersion = 2;
    assert.throws(() => renderer.render(node, "{{ ref('orders') }}"), /unknown model orders/);
    assert.match(renderer.render(node, "{{ ref('orders', version=1) }}").sql, /orders/);
  });
});

test("uses local or deferred relations according to adapter metadata", async () => {
  await fixture(async ({ discovered, node }) => {
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    const deferredRelations = new Map([[orders.uniqueId, { relation: { database: "prod", schema: "history", identifier: "orders_v1" }, type: "view" }]]);
    for (const exists of [true, false]) {
      let calls = 0;
      const adapter = {
        type: "duckdb",
        quote: (name) => `"${name}"`,
        renderRelation: ({ database, schema, identifier }) => [database, schema, identifier].filter(Boolean).join("."),
        getRelationMetadata: async () => {
          calls += 1;
          return exists ? { type: "table" } : null;
        },
      };
      const renderer = new TemplateRenderer({ discovered, adapter, execute: true, defer: true, deferredRelations });
      const result = await renderer.renderExecuting(node, "{{ ref('orders') }}|{{ ref('orders') }}");
      assert.equal(calls, 1);
      assert.equal(result.sql.includes("prod.history.orders_v1"), !exists);
      assert.equal(result.sql.split("|")[0], result.sql.split("|")[1]);
    }
  });
});

test("renders propagated Databricks relations with normalized unquoted names", async () => {
  await fixture(({ discovered, node }) => {
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    orders.database = "Analytics";
    orders.schema = "Sales";
    orders.alias = "Orders";
    orders.effectivePropagationTarget = "databricks";
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "databricks", schema: "default" } });
    const result = renderer.render(node, "{{ ref('orders') }}|{{ ref('orders').quote_policy.identifier }}");
    assert.equal(result.sql, "analytics.sales.orders|False");
    assert.ok(node.dependsOn.includes(orders.uniqueId));
  });
});

test("resolves catalog aliases and external source paths without duplicating roots", async () => {
  await fixture(({ discovered, node }) => {
    const source = discovered.sources[0];
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb", schema: "main" } });
    const render = () => renderer.render(node, "{{ source('raw', 'orders') }}").sql;
    discovered.catalogs.push({ name: "files", type: "local_filesystem", config: { duckdb: { attach_as: "attached", root_path: "/warehouse/" } } });
    source.config.catalog_name = " Files ";
    assert.match(render(), /attached.*raw_data.*orders/);
    for (const [location, expected] of [
      ["data/{identifier}.parquet", /'\/warehouse\/data\/orders\.parquet'/],
      ["/absolute/{identifier}.parquet", /'\/absolute\/orders\.parquet'/],
      ["s3://bucket/{identifier}.parquet", /'s3:\/\/bucket\/orders\.parquet'/],
      ["read_parquet('{identifier}.parquet')", /read_parquet\('orders\.parquet'\)/],
      ["'already quoted'", /'already quoted'/],
    ]) {
      source.config.external_location = location;
      assert.match(render(), expected, location);
    }
    delete source.config.external_location;
    source.config.meta = { external_location: "meta/{name}.csv", formatter: "newstyle" };
    assert.match(render(), /'\/warehouse\/meta\/orders\.csv'/);
  });
});

test("uses catalog schemas only when a source has no explicit schema", async () => {
  await fixture(({ discovered, node }) => {
    const source = discovered.sources[0];
    discovered.catalogs.push({ name: "warehouse", type: "local_filesystem", config: { default: { default_schema: " curated ", attach_as: "attached" } } });
    source.config.catalog_name = "warehouse";
    source.schemaExplicit = false;
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb", schema: "main" } });
    const render = () => renderer.render(node, "{{ source('raw', 'orders').schema }}|{{ source('raw', 'orders').database }}").sql;
    const relationName = () => buildManifest(discovered).sources[source.uniqueId].relation_name;
    assert.equal(render(), "curated|attached");
    assert.equal(relationName(), '"attached"."curated"."orders"');
    source.schemaExplicit = true;
    assert.equal(render(), "raw_data|attached");
    assert.equal(relationName(), '"attached"."raw_data"."orders"');
  });
});

test("reads source catalog names from supported warehouse config spellings", async () => {
  await fixture(({ discovered, node }) => {
    const source = discovered.sources[0];
    discovered.catalogs.push({
      name: "files",
      type: "local_filesystem",
      config: { duckdb: { attach_as: "attached", root_path: "/warehouse/" } },
    });
    source.config.external_location = "{identifier}.parquet";
    source.config.formatter = "newstyle";
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb", schema: "main" } });
    const render = () => renderer.render(node, "{{ source('raw', 'orders') }}").sql;

    for (const config of [
      { catalog_name: "files" },
      { catalogName: "files" },
      { __warehouse_specific_config__: { catalog_name: "files" } },
      { warehouseSpecificConfig: { catalog_name: "files" } },
    ]) {
      for (const key of ["catalog_name", "catalogName", "__warehouse_specific_config__", "warehouseSpecificConfig"]) delete source.config[key];
      Object.assign(source.config, config);
      assert.match(render(), /attached.*warehouse.*orders|\/warehouse\/orders\.parquet/, JSON.stringify(config));
    }

    source.config.__warehouse_specific_config__ = [];
    delete source.config.warehouseSpecificConfig;
    assert.match(render(), /orders\.parquet/);
  });
});

test("uses profile relation names and accepts relation aliases in generic test helpers", async () => {
  await fixture(({ discovered, node }) => {
    node.database = undefined;
    node.schema = "";
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb", database: "warehouse", schema: "analytics" } });
    assert.equal(renderer.render(node, "{{ this.database }}|{{ this.schema }}").sql, "warehouse|analytics");

    const relations = [
      "{{ get_where_subquery({'identifier': 'by_identifier'}) }}",
      "{{ get_where_subquery({'name': 'by_name'}) }}",
      "{{ get_where_subquery({'table': 'by_table'}) }}",
    ];
    for (const [index, expression] of relations.entries()) {
      assert.ok(renderer.render(node, expression).sql.includes(["by_identifier", "by_name", "by_table"][index]));
    }
  });
});

test("uses target profile schemas for references and SQL functions without model schemas", async () => {
  await fixture(async ({ root }) => {
    await mkdir(path.join(root, "functions"));
    await writeFile(path.join(root, "functions", "calculate_total.sql"), "value * 2");
    await writeFile(
      path.join(root, "functions", "functions.yml"),
      "version: 2\nfunctions:\n  - name: calculate_total\n    arguments:\n      - name: value\n        data_type: INTEGER\n    returns:\n      data_type: INTEGER\n",
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const node = discovered.nodes.find((candidate) => candidate.name === "report");
    assert.ok(node);
    const target = discovered.nodes.find((candidate) => candidate.name === "orders");
    assert.ok(target);
    target.database = undefined;
    target.schema = "";
    const functionNode = discovered.nodes.find((candidate) => candidate.resourceType === "function" && candidate.name === "calculate_total");
    assert.ok(functionNode);
    functionNode.database = undefined;
    functionNode.schema = "";
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb", database: "warehouse", schema: "profile_schema" } });
    const rendered = renderer.render(node, "{{ ref('orders') }}|{{ function('calculate_total') }}");
    assert.match(rendered.sql, /warehouse.*profile_schema.*orders/);
    assert.match(rendered.sql, /warehouse.*profile_schema.*calculate_total/);
  });
});

test("returns empty relation columns when execution has no adapter", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered, execute: true });
    assert.equal(renderer.render(node, "{{ adapter.get_columns_in_relation(api.Relation.create(none, 'main', 'orders')) | length }}").sql, "0");
    assert.equal(renderer.render(node, "{{ adapter.get_relation(none) is none }}").sql, "True");
  });
});

test("prints query results with the legacy positional width and explicit width positions", async (t) => {
  await fixture(async ({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      execute: async () => ({ columns: ["label"], rows: [["a long value"]], rowCount: 1 }),
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let table;
    await renderer.renderExecuting(node, "{{ capture(run_query('select label')) }}", {
      capture(value) {
        table = value;
        return "";
      },
    });
    const output = [];
    const write = t.mock.method(process.stdout, "write", (chunk) => {
      output.push(String(chunk));
      return true;
    });
    try {
      renderer.render(node, "{{ table.print_table(20, 6, 5) }}", { table });
      renderer.render(node, "{{ table.print_table(20, 6, 6, 4) }}", { table });
    } finally {
      write.mock.restore();
    }
    assert.match(output.join(""), /a \.\.\./);
    assert.match(output.join(""), /a \.\.\./);
  });
});

test("falls back through source definitions and profile relation names", async () => {
  await fixture(({ discovered, node }) => {
    const source = discovered.sources[0];
    const definition = discovered.sourceDefinitions.get("context_fixture.raw.orders");
    assert.ok(source);
    assert.ok(definition);
    const render = (profile) =>
      new TemplateRenderer({ discovered, ...(profile ? { profile } : {}) }).render(
        node,
        "{{ source('raw', 'orders').database }}|{{ source('raw', 'orders').schema }}|{{ source('raw', 'orders').identifier }}",
      ).sql;

    source.database = undefined;
    source.schema = undefined;
    source.identifier = undefined;
    definition.database = "definition_db";
    definition.schema = "definition_schema";
    definition.identifier = "definition_orders";
    assert.equal(render({ adapterType: "duckdb", database: "profile_db", schema: "profile_schema" }), "definition_db|definition_schema|definition_orders");

    definition.database = undefined;
    definition.schema = undefined;
    definition.identifier = "orders";
    assert.equal(render({ adapterType: "duckdb", database: "profile_db", schema: "profile_schema" }), "profile_db|profile_schema|orders");
    assert.equal(render(undefined), "None|main|orders");
  });
});

test("renders declared sources when their manifest nodes are unavailable", async () => {
  await fixture(({ discovered, node }) => {
    const definition = discovered.sourceDefinitions.get("context_fixture.raw.orders");
    assert.ok(definition);
    discovered.sources = [];
    definition.database = "warehouse";
    definition.schema = "staging";
    definition.identifier = "orders_external";
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "duckdb", database: "profile_db", schema: "profile_schema" } });
    assert.equal(
      renderer.render(node, "{{ source('raw', 'orders').database }}|{{ source('raw', 'orders').schema }}|{{ source('raw', 'orders').identifier }}").sql,
      "warehouse|staging|orders_external",
    );
    definition.database = undefined;
    definition.schema = undefined;
    assert.equal(
      renderer.render(node, "{{ source('raw', 'orders').database }}|{{ source('raw', 'orders').schema }}|{{ source('raw', 'orders').identifier }}").sql,
      "profile_db|profile_schema|orders_external",
    );
  });
});

test("preserves escaped quotes while replacing macro calls", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered, macroOverrides: { answer: 42 } });
    const source = String.raw`{{ answer("a\\\"b)", nested('c)')) }}|{{ "answer(1)" }}|{{ 'answer(2)' }}`;
    assert.equal(renderer.render(node, source).sql, "42|answer(1)|answer(2)");
    assert.throws(() => renderer.render(node, "{{ answer('unterminated) }}"), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("records unresolved project hooks without losing valid hook dependencies", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(String(message)));
  await fixture(async ({ root }) => {
    await writeFile(
      path.join(root, "dbt_project.yml"),
      [
        "name: context_fixture",
        "version: '1.0'",
        "config-version: 2",
        "on-run-start:",
        "  - \"select * from {{ ref('missing') }}\"",
        "  - \"select * from {{ ref('orders') }}\"",
        "on-run-end:",
        "  - \"select * from {{ source('raw', 'orders') }}\"",
      ].join("\n"),
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const hooks = new TemplateRenderer({ discovered }).resolveProjectHookDependencies();
    assert.equal(hooks.size, 2);
    assert.ok(warnings.some((warning) => warning.includes("Could not resolve references") && warning.includes("missing")));
    const operations = Object.values(buildManifest(discovered).nodes).filter((entry) => entry.resource_type === "operation");
    assert.equal(operations.length, 3);
    assert.ok(operations.some((entry) => entry.depends_on.nodes.includes("model.context_fixture.orders")));
    assert.ok(operations.some((entry) => entry.depends_on.nodes.includes("source.context_fixture.raw.orders")));
    assert.ok(operations.some((entry) => entry.depends_on.nodes.length === 0));
  });
});

test("limits and redacts debug snapshots for nonstandard values", async () => {
  const previous = process.env.DBT_ENGINE_MACRO_DEBUGGING;
  try {
    await fixture(({ discovered, node }) => {
      let debug;
      new TemplateRenderer({ discovered }).render(node, "{{ capture(debug) }}", {
        capture: (callback) => {
          debug = callback;
          return "";
        },
      });
      process.env.DBT_ENGINE_MACRO_DEBUGGING = "write";
      const many = Object.fromEntries(Array.from({ length: 105 }, (_, index) => ["key" + index, index]));
      const inaccessible = Object.defineProperty({}, "value", {
        enumerable: true,
        get() {
          throw new Error("unavailable");
        },
      });
      const snapshot = debug.call({
        ctx: {
          many,
          inaccessible,
          invalidDate: new Date(NaN),
          symbol: Symbol("marker"),
          callback: function example() {},
          infinity: Infinity,
          absent: undefined,
          nested: { a: { b: { c: "deep" } } },
          apiKey: "visible",
          access_key: "hidden",
        },
      });
      assert.match(snapshot, /\[Invalid Date\]/);
      assert.match(snapshot, /Symbol\(marker\)/);
      assert.match(snapshot, /Function example/);
      assert.match(snapshot, /\[unavailable\]/);
      assert.match(snapshot, /__truncated_keys__/);
      assert.match(snapshot, /\[Object\]/);
      assert.doesNotMatch(snapshot, /hidden/);
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_MACRO_DEBUGGING;
    else process.env.DBT_ENGINE_MACRO_DEBUGGING = previous;
  }
});

test("constructs dictionaries from pairs and validates malformed inputs", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        pairs: new Map([
          ["a", 1],
          ["b", 2],
        ]),
        pairSet: new Set([
          ["a", 1],
          ["b", 2],
        ]),
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const expression of ["dict(pairs).a", "dict(pairSet).a", "dict([['a', 1], ['b', 2]], a=3).a", "dict({'a': 1}, a=3).a", "dict(['ab']).a"]) {
      const expected = expression === "dict(['ab']).a" ? "b" : expression.includes("a=3") ? "3" : "1";
      assert.equal(render(expression), expected, expression);
    }
    for (const expression of ["dict(1)", "dict([['a']])", "dict([1])", "dict({}, {})"]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("accepts iterable dictionary pairs and validates their lengths", async () => {
  await fixture(({ discovered, node }) => {
    class Pairs {
      *[Symbol.iterator]() {
        yield new Set(["first", 1]);
        yield {
          *[Symbol.iterator]() {
            yield "second";
            yield 2;
          },
        };
      }
    }
    class InvalidPairs {
      *[Symbol.iterator]() {
        yield new Set(["only"]);
      }
    }
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        pairs: new Pairs(),
        invalidPairs: new InvalidPairs(),
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    assert.equal(render("dict(pairs, third=3).first ~ ',' ~ dict(pairs).second"), "1,2");
    assert.throws(() => render("dict(invalidPairs)"), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("applies truth, plural, and default filters to native collections", async () => {
  await fixture(({ discovered, node }) => {
    const values = [
      [new Map(), false, "s"],
      [new Map([["id", 1]]), true, ""],
      [new Set(), false, "s"],
      [new Set(["a", "b"]), true, "s"],
      [{}, false, "s"],
      [{ id: 1 }, true, ""],
      [0n, false, "s"],
      [1n, true, ""],
      [2n, true, "s"],
    ];
    const renderer = new TemplateRenderer({ discovered });
    for (const [value, truth, plural] of values) {
      const result = renderer.render(node, "{{ value | bool }}|{{ value | pluralize }}|{{ value | default('empty', true) }}", { value }).sql;
      const expectedValue = renderer.render(node, "{{ value }}", { value }).sql;
      assert.equal(result, `${truth ? "True" : "False"}|${plural}|${truth ? expectedValue : "empty"}`);
    }
    for (const expression of [
      "'x' | default(default_value='a', other='b')",
      "'x' | default(boolean=true, use_default=true)",
      "'x' | default('a', default_value='b')",
      "'x' | default('a', true, boolean=false)",
      "'x' | default(unknown=true)",
      "'x' | indent(-1)",
      "'x' | indent(unknown=true)",
      "1.5 | pluralize",
      "none | pluralize",
    ]) {
      assert.throws(() => renderer.render(node, "{{ " + expression + " }}"), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("compares unequal native collections and numeric values", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        big: 2n,
        map: new Map([["a", 1]]),
        set: new Set([1]),
        date: new Date("2025-01-01T00:00:00Z"),
      },
    });
    for (const expression of [
      "big is equalto(2)",
      "2 is equalto(big)",
      "true is equalto(1)",
      "map is not equalto({'a': 1})",
      "set is not equalto([1])",
      "date is not equalto('2025-01-01')",
      "{'a': 1} is not equalto({'b': 1})",
      "[1] is not equalto([1, 2])",
    ]) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}").sql, "True", expression);
    }
  });
});

test("validates collection filter options and compares nested attributes", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        rows: [{ nested: { value: "b" } }, { nested: { value: "A" } }, { nested: {} }],
        pairs: [
          ["a", 2],
          ["a", 1],
          ["b", 0],
        ],
        map: new Map([["nested", new Map([["value", 3]])]]),
        big: 2n,
        infinity: Number.POSITIVE_INFINITY,
        nan: Number.NaN,
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["rows | map(attribute='nested.value', default='missing') | join(',')", "b,A,missing"],
      ["pairs | sort(attribute='0,1') | map(attribute=1) | join(',')", "1,2,0"],
      ["pairs | sort(reverse=true, attribute=1) | map(attribute=1) | join(',')", "2,1,0"],
      ["[map] | map(attribute='nested.value') | first", "3"],
      ["['abc', 'de'] | map(attribute=1) | join(',')", "b,e"],
      ["['Ab', 'ab', 'C'] | unique(case_sensitive=true) | join(',')", "Ab,ab,C"],
      ["{'a': 2, 'b': 1} | dictsort(by='value', reverse=true) | map(attribute=0) | join(',')", "a,b"],
      ["[1, 2, 3] | batch(2, fill_with=0) | map('join', ':') | join(';')", "1:2;3:0"],
      ["[1, 2, 3] | slice(2, fill_with=0) | map('join', ':') | join(';')", "1:2;3:0"],
      ["[big, infinity] | sort | first", "2"],
      ["[infinity, big] | sort | last", "Infinity"],
      ["'aaa' | replace('', '-', 2)", "-a-aa"],
      ["'abc' | replace('z', 'x', 0)", "abc"],
      ["'hello world' | truncate(8, false, '~', 0)", "hello~"],
      ["'abcdefgh' | truncate(5, true, '~', 0)", "abcd~"],
    ]) {
      assert.equal(render(expression), expected, expression);
    }
    for (const expression of [
      "rows | sort(1, 2, 3, 4)",
      "rows | sort(true, reverse=false)",
      "rows | sort(unknown=true)",
      "rows | sort(attribute='nested.value')",
      "rows | groupby('a', none, true, 4)",
      "rows | groupby('a', attribute='b')",
      "rows | groupby('a', unknown=true)",
      "rows | groupby(1.5)",
      "{} | dictsort(false, 'key', false, 4)",
      "{} | dictsort(false, by='key', case_sensitive=true)",
      "{} | dictsort(unknown=true)",
      "[] | dictsort",
      "[] | sum(1, 2, 3)",
      "[] | sum(none, 2, start=1)",
      "[] | sum(attribute=1.5)",
      "[] | sum(start=none, unknown=1)",
      "[] | batch(1, 2, 3)",
      "[] | batch(unknown=1)",
      "[] | slice(1, 2, 3)",
      "[] | slice(unknown=1)",
      "'abc' | truncate(1, false, '.', 0, 3)",
      "'abc' | truncate(unknown=true)",
      "'abc' | truncate(1, false, 2)",
      "'abc' | truncate(1, false, '.', -1)",
      "'abc' | replace('a', 'b', 1.5)",
      "'abc' | indent(1, true, true, 4)",
      "[] | select(2)",
      "[] | selectattr()",
      "[] | rejectattr(2.5)",
      "[] | min(false, none, 1)",
      "[] | max(unknown=true)",
      "[] | map(attribute=1.5)",
      "[] | unique(false, 'a', 1)",
      "[] | unique(unknown=true)",
      "[] | items",
      "[big, nan] | sort",
    ]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("selects and rejects values using keyword test arguments", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: { rows: [{ nested: { count: 1 } }, { nested: { count: 2 } }, { nested: { count: 4 } }] },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["rows | selectattr(attribute='nested.count', test='divisibleby', divisor=2) | map(attribute='nested.count') | join(',')", "2,4"],
      ["rows | rejectattr(attribute='nested.count', test='gt', other=1) | map(attribute='nested.count') | join(',')", "1"],
      ["[1, 2, 3, 4] | select(test='divisibleby', divisor=2) | join(',')", "2,4"],
      ["[0, 1, 2] | reject | join(',')", "0"],
    ]) {
      assert.equal(render(expression), expected, expression);
    }
  });
});

test("reports invalid namespace and filter arguments and strips complete HTML comments", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const expression of [
      "namespace({}, {})",
      "namespace(1)",
      "namespace(none)",
      "namespace([])",
      "'abc' | replace('a')",
      "['a', 'b'] | join(',', d=';')",
    ]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
    assert.equal(render("'a<!-- one -->b<!-- two -->c' | striptags"), "abc");
    assert.equal(render("'a<!-- unfinished' | striptags"), "a<!-- unfinished");
  });
});

test("uses empty relation introspection when rendering SQL for linting", async () => {
  await fixture(({ discovered, node }) => {
    const template = "{{ adapter.get_relation(this) is none }}|{{ adapter.get_relation(none, 'main', 'orders') is none }}";
    const normal = new TemplateRenderer({ discovered });
    const empty = new TemplateRenderer({ discovered, emptyIntrospection: true });
    assert.equal(normal.render(node, template).sql, "False|False");
    assert.equal(empty.render(node, template).sql, "True|True");
  });
});

test("splits whitespace and explicit separators with boundary counts", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered, contextOverrides: { count: 2n, unlimited: -1n } });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["'' | split(none, 2) | length", "0"],
      ["'single' | split(none, 2) | join('|')", "single"],
      ["'a' | split(none, 0) | join('|')", "a"],
      ["' a b c ' | split(none, -1) | join('|')", "a|b|c"],
      ["'a::b::c' | split('::', 1) | join('|')", "a|b::c"],
      ["'a::b::c' | split('::', count) | join('|')", "a|b|c"],
      ["'a::b' | split('::', unlimited) | join('|')", "a|b"],
    ])
      assert.equal(render(expression), expected, expression);
    for (const expression of ["'a' | split(',', 1, 2)", "'a' | split(unknown=1)", "'a' | split(',', 1, split=';')", "'a' | split(none, 1.5)"]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("preserves Python whitespace split boundaries", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    assert.equal(renderer.render(node, "[{{ '  a  b c ' | split(none, 1) | join('|') }}]").sql, "[a|b c ]");
    for (const [expression, expected] of [
      ["'  a  b ' | split(none, 0) | join('|')", "a  b "],
      ["'  a  b ' | split(none, 2) | join('|')", "a|b"],
      ["'  ' | split(none, 1) | length", "0"],
    ])
      assert.equal(renderer.render(node, `[{{ ${expression} }}]`).sql, `[${expected}]`);
  });
});

test("reports unresolved project hook dependencies without losing valid hooks", async (t) => {
  t.mock.method(console, "warn", () => {});
  await fixture(async ({ root }) => {
    await writeFile(
      path.join(root, "dbt_project.yml"),
      [
        "name: context_fixture",
        "version: '1.0'",
        "config-version: 2",
        "on-run-start:",
        "  - \"select * from {{ ref('orders') }}\"",
        "  - \"select * from {{ ref('missing') }}\"",
      ].join("\n"),
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const renderer = new TemplateRenderer({ discovered });
    const hooks = renderer.resolveProjectHookDependencies();
    assert.equal(hooks.size, 1);
    assert.match([...hooks.values()][0].sql, /orders/);
    const operations = Object.values(buildManifest(discovered).nodes).filter((entry) => entry.resource_type === "operation");
    assert.ok(operations.some((entry) => entry.depends_on.nodes.includes("model.context_fixture.orders")));
    assert.ok(operations.some((entry) => entry.depends_on.nodes.length === 0));
  });
});

test("keeps project hook dependency maps stable across repeated resolution", async () => {
  await fixture(async ({ root }) => {
    await writeFile(
      path.join(root, "dbt_project.yml"),
      [
        "name: context_fixture",
        "version: '1.0'",
        "config-version: 2",
        "on-run-start:",
        "  - \"select * from {{ ref('orders') }} join {{ ref('orders') }} using (id)\"",
        "on-run-end:",
        "  - \"select * from {{ ref('orders') }}\"",
        "  - \"select * from {{ source('raw', 'orders') }}\"",
      ].join("\n"),
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const renderer = new TemplateRenderer({ discovered });
    const first = renderer.resolveProjectHookDependencies();
    const second = renderer.resolveProjectHookDependencies();
    assert.deepEqual([...second], [...first]);
    assert.equal(second.size, 3);
    const manifest = buildManifest(discovered);
    const operations = Object.values(manifest.nodes).filter((entry) => entry.resource_type === "operation");
    const ordersId = "model.context_fixture.orders";
    const sourceId = "source.context_fixture.raw.orders";
    for (const dependency of [ordersId, sourceId]) {
      const children = manifest.child_map[dependency].filter((id) => operations.some((operation) => operation.unique_id === id));
      assert.equal(new Set(children).size, children.length);
      for (const child of children) assert.ok(manifest.parent_map[child].includes(dependency));
    }
    assert.equal(manifest.child_map[ordersId].filter((id) => operations.some((operation) => operation.unique_id === id)).length, 2);
    assert.equal(manifest.child_map[sourceId].filter((id) => operations.some((operation) => operation.unique_id === id)).length, 1);
  });
});

test("resolves project hook references when optional operation metadata is absent", async () => {
  await fixture(async ({ root }) => {
    await writeFile(
      path.join(root, "dbt_project.yml"),
      ["name: context_fixture", "version: '1.0'", "config-version: 2", "on-run-start:", "  - \"select * from {{ ref('orders') }}\""].join("\n"),
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const renderer = new TemplateRenderer({ discovered });
    const operation = Object.values(renderer.graph.nodes).find((entry) => entry.resource_type === "operation");
    assert.ok(operation);
    const uniqueId = operation.unique_id;
    for (const key of ["name", "path", "original_file_path", "fqn", "database", "schema", "alias", "tags", "adapter", "depends_on"]) {
      delete operation[key];
    }
    delete renderer.graph.child_map[uniqueId];

    assert.equal(renderer.resolveProjectHookDependencies().size, 0);
    assert.deepEqual(operation.depends_on.nodes, ["model.context_fixture.orders"]);
    assert.deepEqual(renderer.graph.parent_map[uniqueId], ["model.context_fixture.orders"]);
    assert.ok(renderer.graph.child_map["model.context_fixture.orders"].includes(uniqueId));
  });
});

test("preserves quoted aliases and handles SQL trivia in empty rewrites", async () => {
  await fixture(({ discovered, node }) => {
    discovered.project.config.raw.flags = { use_v2_empty_sql_rewrite: true };
    const renderer = new TemplateRenderer({ discovered, empty: true });
    for (const alias of ['"a""b"', "`a``b`", "[a]]b]", "orders_alias"]) {
      for (const separator of [" as ", " /* comment */ as ", " "]) {
        const sql = renderer.render(node, "select * from {{ ref('orders') }}" + separator + alias + " where true").sql;
        assert.ok(sql.includes(alias + " where true"), sql);
        assert.doesNotMatch(sql, /__dbt_empty_alias/);
      }
    }
    for (const suffix of ["", " where true", " -- comment\n where true", " join other on true", " -- trailing comment", " /* unfinished comment"]) {
      const sql = renderer.render(node, "select * from {{ ref('orders') }}" + suffix).sql;
      assert.match(sql, /AS "orders"/);
    }
  });
});

test("rewrites the current relation only when it is used as SQL in empty mode", async () => {
  await fixture(({ discovered, node }) => {
    discovered.project.config.raw.flags = { use_v2_empty_sql_rewrite: true };
    const renderer = new TemplateRenderer({ discovered, empty: true });
    const sql = renderer.render(node, "select * from {{ this }} as current_model where true").sql;
    assert.match(sql, /\(SELECT \* FROM .* WHERE FALSE LIMIT 0\) as current_model where true/);
    assert.doesNotMatch(sql, /__dbt_empty_/);
    assert.equal(renderer.render(node, "{{ this.identifier }}").sql, node.alias);
    const normal = new TemplateRenderer({ discovered }).render(node, "select * from {{ this }}").sql;
    assert.doesNotMatch(normal, /LIMIT 0|__dbt_empty_/);
  });
});

test("resolves scoped variables and limits variables in query comments", async () => {
  await fixture(({ discovered, node }) => {
    const packageProject = {
      ...discovered.project,
      root: "/packages/example",
      config: {
        ...discovered.project.config,
        name: "example",
        vars: { shared: "package global", example: { local: "package scoped", shared: "package scoped" } },
      },
    };
    discovered.resourceProjects.push(packageProject);
    discovered.project.config.vars = { shared: "root global", example: { shared: "root scoped", root_only: "root scoped only" } };
    const packageNode = { ...node, packageName: "example" };
    const renderer = new TemplateRenderer({ discovered, variables: { cli: false } });
    const source = "{{ var('shared') }}|{{ var('local') }}|{{ var('root_only') }}|{{ var('cli') }}";
    assert.equal(renderer.render(packageNode, source).sql, "root scoped|package scoped|root scoped only|False");
    assert.equal(renderer.render(packageNode, "{{ var.has_var('local') }}|{{ var.has_var('missing') }}").sql, "True|False");
    const comment = new TemplateRenderer({ discovered, variables: { cli: false }, queryCommentMode: true });
    assert.equal(comment.render(packageNode, "{{ var('cli') }}|{{ var('local', 'fallback') }}|{{ var.has_var('shared') }}").sql, "False|fallback|False");
    assert.throws(() => comment.render(packageNode, "{{ var('shared') }}"), /Required var/);
    assert.throws(() => renderer.render(packageNode, "{{ var.has_var(3) }}"), /variable name/);
    assert.equal(renderer.render(node, "{{ var('shared') }}").sql, "root global");
  });
});

test("captures YAML expressions around quoted braces, raw blocks and comments", async () => {
  await fixture(({ root, discovered }) => {
    const yaml = new ProjectYamlRenderer({
      project: discovered.project,
      resourceProjects: discovered.resourceProjects,
      macroFiles: discovered.macroFiles,
      docs: discovered.docs,
    });
    const source = [
      "# ordinary comment",
      "nested: {{ {'outer': {'value': [1, 2]} } }}",
      "quoted: {{ 'a}}b' }}",
      'literal: "{% raw %}{{ literal }}{% endraw %}"',
      'hash: "a # {{ 3 }}"',
      "trailing: {{ true }} # ordinary comment",
      "trimmed_start: \"{{- 'value' }}\"",
      "trimmed: {{ 4 -}}",
      "{# An unfinished expression is ignored here: {{ #}",
    ].join("\n");
    const rendered = yaml.renderSchema(source, path.join(root, "models/properties.yml"), "context_fixture");
    assert.deepEqual(parse(rendered), {
      nested: { outer: { value: [1, 2] } },
      quoted: "a}}b",
      trimmed: 4,
      trimmed_start: "value",
      literal: "{{ literal }}",
      hash: "a # 3",
      trailing: true,
    });
  });
});

test("formats numeric and collection values across Jinja filters", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        big: 9007199254740993n,
        small: 1n,
        neg: -3n,
        inf: Number.POSITIVE_INFINITY,
        minusInf: Number.NEGATIVE_INFINITY,
        nan: Number.NaN,
        mapping: new Map([
          ["a b", "c/d"],
          ["flag", true],
        ]),
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["[big, 1, small] | sum", "9007199254740995"],
      ["[1, big] | sum", "9007199254740994"],
      ["[small, 1.5] | sum", "2.5"],
      ["[big, inf, small] | sort | join(',')", "1,9007199254740993,inf"],
      ["[minusInf, small] | sort | join(',')", "-inf,1"],
      ["neg | abs", "3"],
      ["big | round", "9007199254740993"],
      ["'0b101' | int(base=0)", "5"],
      ["'0o17' | int(base=0)", "15"],
      ["'0x1f' | int(base=0)", "31"],
      ["'3.7' | int", "3"],
      ["nan | int", "0"],
      ["'bad' | float(7)", "7"],
      ["'1.2e2' | float", "120"],
      ["'abc' | replace('', '-', 2)", "-a-bc"],
      ["'abc' | replace('b', 'x', -1)", "axc"],
      ["mapping | urlencode", "a+b=c%2Fd&flag=True"],
      ["['a', 'b'] | pluralize('one', 'many')", "many"],
      ["[1] | pluralize('one', 'many')", "one"],
    ])
      assert.equal(render(expression), expected, expression);
    for (const expression of ["[nan, big] | sort", "1.5 | pluralize", "'x' | round", "'a' | replace('a', 'b', 1.5)"]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("renames named query rows and preserves names through table operations", async () => {
  await fixture(async ({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      execute: async () => ({ columns: ["id"], rows: [[1], [2], [3]], rowCount: 3, rowNames: ["First Row", null, "Third Row"] }),
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let table;
    await renderer.renderExecuting(node, "{{ capture(run_query('select id')) }}", {
      capture: (value) => {
        table = value;
        return "";
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}", { table }).sql;
    assert.equal(render("table.rename(row_names={'First Row': 'Start', 'Third Row': 'End'}).row_names | join(',')"), "Start,None,End");
    assert.equal(render("table.rename(row_names=['A', 'B']).row_names | join(',')"), "A,B,Third Row");
    assert.equal(
      render("table.rename(row_names=['First Row', 'Second Row', 'Third Row'], slug_rows=true).row_names | join(',')"),
      "first_row,second_row,third_row",
    );
    assert.equal(render("table.limit(1).rename(slug_rows=true).row_names | join(',')"), "first_row");
    assert.throws(() => render("table.rename(slug_rows=true)"), /unnamed rows/);
    assert.throws(() => render("table.rename({}, {}, false, false, true)"), /four positional/);
    assert.throws(() => render("table.rename({}, column_names={})"), /more than once/);
  });
});

test("handles non-iterable Jinja globals and serialization fallbacks", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["set(3) is none", "True"],
      ["set(3, default='fallback')", "fallback"],
      ["zip() | length", "0"],
      ["zip(3, default='fallback')", "fallback"],
      ["zip(3) is none", "True"],
      ["fromyaml('[', default='fallback')", "fallback"],
      ["fromjson('invalid', default='fallback')", "fallback"],
    ])
      assert.equal(render(expression), expected, expression);
    for (const expression of ["set_strict(3)", "zip_strict(3)", "fromjson('invalid')"]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("validates dictionary key defaults and integer ranges", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["dict.fromkeys(['a']).a is none", "True"],
      ["dict.fromkeys(iterable=['a'], value=4).a", "4"],
      ["range(true, 4, true) | join(',')", "1,2,3"],
      ["range(3, 3) | length", "0"],
      ["range(0, 3, -1) | length", "0"],
      ["'abc' | replace('', '-', 0)", "abc"],
      ["{'a': none} | xmlattr", ""],
      ["{'a': 'x'} | xmlattr(autospace=false)", 'a="x"'],
    ])
      assert.equal(render(expression), expected, expression);
    for (const expression of [
      "dict.fromkeys(['a'], iterable=['b'])",
      "dict.fromkeys(['a'], 1, value=2)",
      "dict.fromkeys(['a'], 1, 2)",
      "dict.fromkeys(['a'], unknown=1)",
      "range(1.5)",
      "range(1, '3')",
      "range(1, 3, '1')",
      "range(1, 2, 3, 4)",
    ])
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
  });
});

test("formats Jinja numeric edge values and validates filter options", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        attributes: new Map([
          ["title", 'A&B "C"'],
          ["hidden", null],
        ]),
        bigNegative: -9007199254740993n,
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["bigNegative | abs", "9007199254740993"],
      ["'[' ~ ('abc' | center(7)) ~ ']'", "[  abc  ]"],
      ["('abc' | safe) | replace('b', 'x')", "axc"],
      ["attributes | xmlattr(autospace=false)", 'title="A&amp;B &#34;C&#34;"'],
      ["'%e' | format(12)", "1.200000e+1"],
      ["'%.2E' | format(12)", "1.20E+1"],
      ["'%.4g' | format(12.345)", "12.35"],
      ["'%.2f' | format(1.25)", "1.25"],
      ["'3.5' | float", "3.5"],
      ["'bad' | float(8)", "8"],
      ["'a b' | wordcount", "2"],
      ["['a'] | wordcount", "1"],
    ])
      assert.equal(render(expression), expected, expression);
    for (const expression of [
      "attributes | xmlattr(true, false)",
      "attributes | xmlattr(unknown=true)",
      "'abc' | replace('a', 'b', count='bad')",
      "'abc' | round(1.5)",
      "'abc' | trim(3)",
      "'abc' | center(width='bad')",
      "'abc' | upper(unknown=true)",
    ])
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
  });
});

test("wraps documentation text with explicit breaks and long-word options", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["'alpha beta gamma' | wordwrap(10)", "alpha beta\ngamma"],
      ["'abc-defgh' | wordwrap(5, wrapstring=' / ')", "abc- / defgh"],
      ["'abcdefgh' | wordwrap(3, break_long_words=false)", "abcdefgh"],
      ["'abcdefgh' | wordwrap(3, break_on_hyphens=false)", "abc\ndef\ngh"],
      ["text | wordwrap(4)", "one\n\ntwo"],
      ["'' | wordwrap(4)", ""],
    ]) {
      assert.equal(renderer.render(node, "{{ " + expression + " }}", { text: "one\n\ntwo" }).sql, expected, expression);
    }
    for (const expression of ["'text' | wordwrap(0)", "'text' | wordwrap(unknown=true)", "'text' | wordwrap(1, true, ' ', true, 5)"]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("resolves project and package materializations through adapter inheritance", async () => {
  await fixture(({ discovered, node, root }) => {
    const addMacros = (packageName, source) => {
      discovered.macroFiles.push({
        packageName,
        source,
        absolutePath: path.join(root, packageName, "materializations.sql"),
        relativePath: "materializations.sql",
        projectRoot: root,
      });
    };
    addMacros(
      "context_fixture",
      [
        "{% materialization fast, adapter='spark' %}spark SQL{% endmaterialization %}",
        "{% materialization fast, adapter='default' %}default SQL{% endmaterialization %}",
      ].join("\n"),
    );
    addMacros(
      "warehouse_package",
      [
        "{% materialization fast, adapter='databricks' %}package SQL{% endmaterialization %}",
        "{% materialization history, adapter='default' %}history SQL{% endmaterialization %}",
        "{% materialization table, adapter='databricks' %}table SQL{% endmaterialization %}",
      ].join("\n"),
    );
    const renderer = new TemplateRenderer({ discovered, profile: { adapterType: "databricks" } });
    node.config.materialized = "fast";
    assert.equal(renderer.materializationMacroName(node), "materialization_fast_spark");
    assert.equal(renderer.render(node, "{{ materialization_fast_spark() }}").sql, "spark SQL");
    node.config.materialized = "history";
    const name = renderer.materializationMacroName(node);
    assert.equal(name, "warehouse_package__materialization_history_default");
    assert.equal(renderer.render(node, `{{ ${name}() }}`).sql, "history SQL");
    node.config.materialized = "table";
    assert.equal(renderer.materializationMacroName(node), undefined);
    node.config.materialized = "missing";
    assert.equal(renderer.materializationMacroName(node), undefined);
  });
});

test("reports duplicate macros and generic test macro names", async () => {
  await fixture(async ({ root }) => {
    await mkdir(path.join(root, "macros"));
    const file = path.join(root, "macros", "definitions.sql");
    for (const source of [
      "{% macro label() %}one{% endmacro %}\n{% macro label() %}two{% endmacro %}",
      "{% macro test_check_value() %}one{% endmacro %}\n{% test check_value(model) %}select 1{% endtest %}",
    ]) {
      await writeFile(file, source);
      await assert.rejects(
        async () => {
          const discovered = await discoverProject(await loadProject(root), { partialParse: false });
          new TemplateRenderer({ discovered });
        },
        { code: "DUPLICATE_MACRO" },
      );
    }
  });
});

test("reports materializations supplied by multiple packages", async () => {
  await fixture(({ discovered, root }) => {
    for (const packageName of ["first_package", "second_package"]) {
      discovered.macroFiles.push({
        packageName,
        source: "{% materialization history, adapter='default' %}select 1{% endmaterialization %}",
        absolutePath: path.join(root, packageName, "materializations.sql"),
        relativePath: "materializations.sql",
        projectRoot: root,
      });
    }
    assert.throws(() => new TemplateRenderer({ discovered }), { code: "DUPLICATE_MATERIALIZATION" });
  });
});

test("reverses Unicode text and validates Jinja filter input types", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    assert.equal(render("'a😀é' | reverse"), "é😀a");
    assert.equal(render("('a<b' | safe) | reverse"), "b<a");
    assert.equal(render("[1, 2, 3] | reverse | join(',')"), "3,2,1");
    assert.equal(render("{'first': 1, 'last': 2} | first"), "first");
    assert.equal(render("{'first': 1, 'last': 2} | last"), "last");
    for (const expression of ["1 | first", "none | last", "'x' | abs", "1 | replace('a')"]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
    assert.throws(() => renderer.render(node, "{% set value = {'x': 1} %}{% set value.x = 2 %}"), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("validates saved query expressions in property YAML", async () => {
  await fixture(({ discovered, root }) => {
    const renderer = new ProjectYamlRenderer({
      project: discovered.project,
      resourceProjects: discovered.resourceProjects,
      macroFiles: discovered.macroFiles,
      docs: discovered.docs,
    });
    const file = path.join(root, "models", "properties.yml");
    const render = (source) => renderer.renderSchema(source, file, "context_fixture");
    assert.match(render("query: {{ Metric(\"net's sales\", group_by=['customer']) }}"), /customer/);
    assert.match(render("query: {{ Dimension('orders__status') }}"), /Dimension/);
    for (const source of [
      "{{ Metric(1) }}",
      "{{ Metric('sales', group_by='customer') }}",
      "{{ Metric('sales', group_by=[1]) }}",
      "{{ Dimension('orders', 1) }}",
    ]) {
      assert.throws(() => render(source), { code: "TEMPLATE_RENDER_ERROR" }, source);
    }
  });
});

test("validates adapter-specific empty relation rewrites", async () => {
  await fixture(({ discovered, node }) => {
    discovered.project.config.raw.flags = { use_v2_empty_sql_rewrite: true };
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    const source = "select * from {{ ref('orders') }}";
    const snowflake = new TemplateRenderer({ discovered, empty: true, profile: { adapterType: "snowflake" } });
    for (const suffix of [" AT (TIMESTAMP => '2025-01-01')", " /* history */ BEFORE (STATEMENT => 'id')", " CHANGES (INFORMATION => DEFAULT)"]) {
      assert.throws(() => snowflake.render(node, source + suffix), /cannot replace a Snowflake relation/);
    }
    const postgres = new TemplateRenderer({ discovered, empty: true, profile: { adapterType: "postgres" } });
    assert.throws(() => postgres.render(node, source), /not supported by the postgres adapter/);
    orders.alias = "orders_*";
    const bigquery = new TemplateRenderer({ discovered, empty: true, profile: { adapterType: "bigquery" } });
    assert.throws(() => bigquery.render(node, source), /requires an explicit alias/);
    assert.match(bigquery.render(node, source + " as o where true").sql, /as o where true/);
  });
});

test("validates query table operations and column references", async () => {
  await fixture(async ({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      execute: async () => ({
        columns: ["id", "status"],
        columnTypes: ["INTEGER", "VARCHAR"],
        rows: [
          [1, "open"],
          [2, null],
          [1, "open"],
        ],
        rowCount: 3,
      }),
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let table;
    await renderer.renderExecuting(node, "{{ capture(run_query('select id, status')) }}", {
      capture: (value) => {
        table = value;
        return "";
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}", { table }).sql;
    assert.equal(render("table.select(['status']).column_names | join(',')"), "status");
    assert.equal(render("table.join(table, left_key=-1, inner=true).num_rows()"), "5");
    assert.equal(render("table.select(['missing']).num_columns()"), "0");
    assert.equal(render("table.distinct(key='id').num_rows()"), "2");
    assert.equal(render("table.group_by('status').items() | length"), "2");
    assert.equal(render("table.rename(column_names={'id': false}).column_names[0]"), "False");
    for (const expression of [
      "table.select(['id'], ['status'])",
      "table.limit(1, 2)",
      "table.limit(-1)",
      "table.distinct('id', 'status')",
      "table.distinct(unknown=true)",
      "table.group_by('id', 'a', 'b', 'c')",
      "table.group_by(key=1)",
      "table.group_by('id', unknown=true)",
      "table.join(table, 'id', 'id', false, false, false, [], 'extra')",
      "table.join(table, left_key='id', inner=true, full_outer=true)",
      "table.join({})",
    ]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("supports map and set selections and preserves row names through query table operations", async () => {
  await fixture(async ({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      execute: async () => ({
        columns: ["Full Name", "Status"],
        rows: [
          ["User01", "open"],
          ["User01", "open"],
          ["User14", null],
        ],
        rowNames: ["First Row", null, "Last Row"],
        rowCount: 3,
      }),
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let table;
    await renderer.renderExecuting(node, "{{ capture(run_query('select names')) }}", {
      capture: (value) => {
        table = value;
        return "";
      },
    });
    const options = (values) => ({ __keywords: true, ...values });
    assert.deepEqual(table.select(new Set(["Status", "missing"])).column_names, ["Status"]);
    assert.deepEqual(table.select(new Map([["Full Name", true]])).column_names, ["Full Name"]);
    assert.deepEqual(table.distinct(new Set(["Full Name"])).row_names, ["First Row", "Last Row"]);
    const renamed = table.rename(
      options({
        column_names: new Map([
          ["Full Name", "Display Name"],
          ["Status", false],
          ["missing", "unused"],
        ]),
        row_names: new Map([
          ["First Row", "Start"],
          ["Last Row", 42],
        ]),
      }),
    );
    assert.deepEqual(renamed.column_names, ["Display Name", "False"]);
    assert.deepEqual(renamed.row_names, ["Start", null, "Last Row"]);
    const slugged = table.rename(options({ column_names: ["A/B", "A/B"], slug_columns: true, regex_pattern: /\//i, separator: "-" }));
    assert.deepEqual(slugged.column_names, ["a-b", "a-b-2"]);
    const grouped = table.group_by(options({ key: "Status", key_name: "status", key_type: "text" }));
    assert.equal(grouped.key_name, "status");
    assert.equal(grouped.key_type, "text");
    assert.deepEqual(grouped.keys(), ["open", null]);
    assert.deepEqual(
      grouped.values().map((group) => group.num_rows()),
      [2, 1],
    );
    assert.equal(table.join(table, options({ left_key: new Set(["Full Name"]), inner: true })).num_rows(), 5);
  });
});

test("resolves incremental state and normalizes stored statement results", async () => {
  await fixture(({ discovered, node }) => {
    const incremental = { ...node, config: { ...node.config, materialized: "incremental" } };
    const renderer = new TemplateRenderer({ discovered, incrementalModels: new Set([node.uniqueId]) });
    assert.equal(renderer.render(incremental, "{{ is_incremental() }}").sql, "True");
    assert.equal(renderer.render(node, "{{ is_incremental() }}").sql, "False");
    const overridden = new TemplateRenderer({ discovered, macroOverrides: { is_incremental: false }, incrementalModels: new Set([node.uniqueId]) });
    assert.equal(overridden.render(incremental, "{{ is_incremental() }}").sql, "False");
    const source = [
      "{% do store_result('sample', {'code': 'OK'}, {'rows': [1]}) %}",
      "{{ load_result('sample').response.code }}|{{ load_result('sample').table.rows | join(',') }}",
      "{% do store_result('empty', [], []) %}",
      "{{ load_result('empty').response | length }}|{{ load_result('empty').table is none }}",
      "{{ run_query(none) is none }}|{{ run_query('   ') is none }}",
    ].join("");
    assert.equal(renderer.render(node, source).sql.trim(), "OK|1" + "0|True" + "True|True");
  });
});

test("bounds distinct queries and adapter operations during rendering", async () => {
  await fixture(async ({ discovered, node }) => {
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (name) => '"' + name + '"',
      execute: async (sql) => {
        calls.push(sql);
        return { columns: [], rows: [], rowCount: 0 };
      },
      createSchema: async (schema) => calls.push(schema),
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    for (const [expression, code, prefix] of [
      ["run_query('select ' ~ i)", "RUN_QUERY_LIMIT", "select "],
      ["adapter.create_schema('schema_' ~ i)", "JINJA_ADAPTER_REQUEST_LIMIT", "schema_"],
    ]) {
      calls.length = 0;
      const template = "{% for i in range(101) %}{% do " + expression + " %}{% endfor %}";
      await assert.rejects(renderer.renderExecuting(node, template), { code });
      assert.equal(calls.length, 100);
      assert.equal(calls[0], prefix + "0");
      assert.equal(calls.at(-1), prefix + "99");
    }
  });
});

test("renders statement results during symbolic and nonexecuting compilation", async () => {
  await fixture(({ discovered, node }) => {
    const source = "{% call statement('result', fetch_result=true) %}select 1{% endcall %}" + "{{ load_result('result').table is none }}";
    assert.equal(new TemplateRenderer({ discovered }).render(node, source).sql, "True");
    const renderer = new TemplateRenderer({ discovered });
    assert.equal(renderer.render(node, "{{ statement() }}{{ load_result('statement').table is none }}").sql, "True");
    assert.equal(renderer.render(node, "{{ statement(7) }}{{ load_result('statement').response | length }}").sql, "0");
    const symbolic = new TemplateRenderer({ discovered, symbolicIntrospection: true });
    const sql = symbolic.render(node, source.replace("table is none", "table.rows[0].your_column")).sql;
    assert.equal(sql, "your_value");
    for (const expression of ["config.require(none)", "config.meta_require(' ')"]) {
      assert.throws(() => symbolic.render(node, "{{ " + expression + " }}"), {
        code: "TEMPLATE_RENDER_ERROR",
        message: /requires a non-empty configuration name/,
      });
    }
  });
});

test("renders date arithmetic while preserving quoted expressions", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered, execute: false });
    const source = [
      "{% set day = modules.datetime.date(2024, 2, 29) %}",
      "{{ (day + modules.datetime.timedelta(days=1)).isoformat() }}",
      "{{ (day - modules.datetime.timedelta(days=1)).isoformat() }}",
      "{{ 'day + modules.datetime.timedelta(days=1)' }}",
    ].join("|");
    assert.equal(renderer.render(node, source).sql, "|2024-03-01|2024-02-28|day + modules.datetime.timedelta(days=1)");
  });
});

test("matches Python string centering and collection representations", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    for (const [value, width, expected] of [
      ["hi", 3, " hi"],
      ["hi", 7, "   hi  "],
      ["abc", 4, "abc "],
      ["abc", 6, " abc  "],
      ["abcd", 7, "  abcd "],
      ["long", 2, "long"],
      ["é", 4, " é  "],
    ]) {
      assert.equal(renderer.render(node, "[{{ value | center(width) }}]", { value, width }).sql, `[${expected}]`);
    }
    const values = ["a'b", 'a"b', null, true, { z: 1, a: [false, "line\nnext"] }];
    assert.equal(renderer.render(node, "{{ value | string }}", { value: values }).sql, `["a'b", 'a"b', None, True, {'z': 1, 'a': [False, 'line\\nnext']}]`);
    assert.equal(
      renderer.render(node, "[{{ value | xmlattr }}]", { value: { enabled: true, hidden: false, count: 0, omitted: null } }).sql,
      '[ enabled="True" hidden="False" count="0"]',
    );
    assert.equal(
      renderer.render(node, "[{{ {'a': [1, 'x'], 'b': {'ok': true}, 'c': '<b>' | safe} | xmlattr }}]").sql,
      '[ a="[1, &#39;x&#39;]" b="{&#39;ok&#39;: True}" c="<b>"]',
    );
    assert.equal(
      renderer.render(node, "{{ {'text': \"it's <safe>\" | safe, 'nested': ['<b>' | safe]} | tojson }}").sql,
      '{"text": "it\\u0027s \\u003csafe\\u003e", "nested": ["\\u003cb\\u003e"]}',
    );
  });
});

test("classifies native iterables and encodes scalar and mapping values", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        values: [[], new Uint8Array([1]), new Set([1]), new Map([["a", 1]]), "abc", null, undefined, 3],
        query: new Map([
          [null, false],
          ["a b", "x/y"],
          ["missing", undefined],
        ]),
      },
    });
    const render = (source) => renderer.render(node, source).sql;
    assert.equal(render("{% for value in values %}{{ value | is_list }} {% endfor %}"), "True True True False False False False False");
    assert.equal(render("{{ query | urlencode }}"), "None=False&a+b=x%2Fy&missing=");
    assert.equal(render("{{ none | urlencode }}|{{ true | urlencode }}|{{ 'a/b c' | urlencode }}"), "None|True|a/b%20c");
  });
});

test("exposes the current materialization type and renders null-safe equality per warehouse", async () => {
  await fixture(({ discovered, node }) => {
    for (const [materialized, expected] of [
      ["table", "table"],
      ["view", "view"],
      ["external", "view"],
      ["table_function", "view"],
      ["materialized_view", "materialized_view"],
      ["dictionary", "dictionary"],
      ["streaming_table", "streaming_table"],
      ["metric_view", "metric_view"],
      ["ephemeral", "cte"],
    ]) {
      node.config.materialized = materialized;
      assert.equal(new TemplateRenderer({ discovered }).render(node, "{{ this.type }}").sql, expected);
    }
    for (const [type, expected] of [
      ["spark", "a <=> b"],
      ["databricks", "a <=> b"],
      ["clickhouse", "(a = b OR (a IS NULL AND b IS NULL))"],
      ["duckdb", "a IS NOT DISTINCT FROM b"],
    ]) {
      const adapter = { type, quote: (name) => name, renderRelation: ({ identifier }) => identifier };
      const renderer = new TemplateRenderer({ discovered, adapter, runtimeFlags: { enable_truthy_nulls_equals_macro: true } });
      assert.equal(renderer.render(node, "{{ equals('a', 'b') }}").sql, expected);
      assert.equal(new TemplateRenderer({ discovered, adapter }).render(node, "{{ equals('a', 'b') }}").sql, "a = b");
    }
  });
});

test("renders filter dispatch, typed values and date settings consistently", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        even: 4n,
        odd: -3n,
        zero: 0n,
        mapping: new Map([
          ["first", 1],
          ["second", 2],
        ]),
        typed: new Uint8Array([1, 2]),
        DATE_FORMAT: "[year]-[ordinal]",
        TIME_FORMAT: "[hour]:[minute]:[second]",
        DATETIME_FORMAT: "unix",
        TIMEZONE: "UTC",
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["even is number", "True"],
      ["even is even", "True"],
      ["odd is odd", "True"],
      ["even is divisibleby(zero)", "False"],
      ["even is divisibleby(even)", "True"],
      ["typed is sequence", "True"],
      ["mapping | items | map(attribute=0) | join(',')", "first,second"],
      ["missing | list | length", "0"],
      ["[{'label':'one'}, {'label':'two'}] | map('label') | join(',')", "one,two"],
      ["['A', 'B'] | map('lower') | join(',')", "a,b"],
      ["'2024-02-29' | dateformat", "2024-060"],
      ["'2024-02-29T12:00:00Z' | timeformat", "12:00:00"],
      ["0 | datetimeformat", "0"],
      ["'2024-02-29' | dateformat(format='short', tz='UTC')", "2024-02-29"],
    ]) {
      assert.equal(render(expression), expected, expression);
    }
    for (const expression of [
      "'2024-02-29' | dateformat(format=42)",
      "'2024-02-29' | dateformat(tz=42)",
      "12 | filesizeformat(unknown=true)",
      "[] | unique(attribute=1.5)",
    ]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("loads deferred relations without querying them and resolves root functions from packages", () =>
  fixture(async ({ root }) => {
    await mkdir(path.join(root, "functions"));
    await writeFile(path.join(root, "functions", "double_value.sql"), "x * 2");
    await writeFile(
      path.join(root, "functions", "functions.yml"),
      "version: 2\nfunctions:\n  - name: double_value\n    arguments:\n      - name: x\n        data_type: INTEGER\n    returns:\n      data_type: INTEGER\n",
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const node = discovered.nodes.find((entry) => entry.name === "report");
    const orders = discovered.nodes.find((entry) => entry.name === "orders");
    const calls = [];
    const adapter = {
      type: "duckdb",
      quote: (value) => value,
      renderRelation: ({ database, schema, identifier }) => [database, schema, identifier].filter(Boolean).join("."),
      getRelationMetadata: async (relation) => {
        calls.push(relation.identifier);
        return null;
      },
    };
    const renderer = new TemplateRenderer({
      discovered,
      adapter,
      execute: true,
      defer: true,
      favorState: true,
      deferredRelations: new Map([[orders.uniqueId, { relation: { schema: "history", identifier: "old_orders" }, type: "table" }]]),
    });
    const loaded = await renderer.renderExecuting(node, "{% set r = ref('orders') %}{{ load_relation(r).identifier }}");
    assert.equal(loaded.sql, "old_orders");
    assert.ok(!calls.includes("old_orders"));
    const packageNode = { ...node, packageName: "dependency" };
    assert.match(renderer.render(packageNode, "{{ function('double_value') }}").sql, /double_value/);
  }));

test("accepts iterable query column keys and validates filter arguments", async () => {
  await fixture(async ({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      execute: async () => ({
        columns: ["id", "status"],
        rows: [
          [1, "open"],
          [2, "paid"],
        ],
        rowCount: 2,
      }),
    };
    const renderer = new TemplateRenderer({
      discovered,
      adapter,
      execute: true,
      contextOverrides: {
        names: new Set(["status"]),
        keys: new Map([["id", true]]),
        indexes: new Set([-2]),
      },
    });
    let table;
    await renderer.renderExecuting(node, "{{ capture(run_query('select id, status')) }}", {
      capture: (value) => {
        table = value;
        return "";
      },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}", { table }).sql;
    assert.equal(render("table.select(names).column_names | join(',')"), "status");
    assert.equal(render("table.select(keys).column_names | join(',')"), "id");
    assert.equal(render("table.join(table, left_key=indexes).num_rows()"), "2");
    assert.equal(render("table.join(table, left_key=keys).num_rows()"), "2");
    for (const expression of [
      "table.select([1])",
      "table.select(42)",
      "table.join(table, left_key=[true])",
      "table.join(table, left_key=[-3])",
      "'a' | replace",
      "'a' | replace(missing, 'b')",
      "['a', 'b'] | join(d=',', delimiter=';')",
    ]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("handles extreme numeric values in Jinja filters", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: { tiny: Number.MIN_VALUE, huge: Number.MAX_VALUE, big: 10n ** 400n },
    });
    const render = (expression) => renderer.render(node, "{{ " + expression + " }}").sql;
    for (const [expression, expected] of [
      ["(tiny | round(324)) == tiny", "True"],
      ["(tiny | round(400)) == tiny", "True"],
      ["(huge | round(-310)) == 0", "True"],
      ["(huge | round(-400)) == 0", "True"],
      ["(true | float) == 1", "True"],
      ["(false | int) == 0", "True"],
      ["('  -Infinity  ' | float) < 0", "True"],
      ["('NaN' | float) is number", "True"],
    ]) {
      assert.equal(render(expression), expected, expression);
    }
    assert.throws(() => render("big | float(17)"), { code: "TEMPLATE_RENDER_ERROR" });
    assert.throws(() => render("huge | round(-308)"), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("joins native collections and preserves stable sorting and numeric uniqueness", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, "X{{ " + expression + " }}X").sql;
    assert.equal(render("[{'a': 1}, {'b': [true, none]}] | join(';')"), "X{'a': 1};{'b': [True, None]}X");
    assert.equal(render("[{'v': [1, 2]}, {'v': [3]}] | join('|', attribute='v')"), "X[1, 2]|[3]X");
    assert.equal(render("[false, 0, true, 1, 2, 2.0] | unique | join(',')"), "XFalse,True,2X");
    assert.equal(render("[{'id': 2}, {'id': 1}] | sort(attribute='missing') | map(attribute='id') | join(',')"), "X2,1X");
    assert.equal(render("[{'id': 2}, {'id': 1}] | sort(attribute='missing,id') | map(attribute='id') | join(',')"), "X1,2X");
    assert.throws(() => render("[{'id': 2}, {}] | sort(attribute='id')"), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("compares and formats native values in Jinja filters", async () => {
  await fixture(({ discovered, node }) => {
    const cycle = [];
    cycle.push(cycle);
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        first_map: new Map([
          ["b", 2],
          ["a", 1],
        ]),
        second_map: new Map([
          ["a", 1],
          ["b", 2],
        ]),
        other_map: new Map([
          ["a", 1],
          ["c", 2],
        ]),
        first_set: new Set([1, 2]),
        second_set: new Set([2, 1]),
        other_set: new Set([1, 3]),
        first_date: new Date("2025-01-01T00:00:00Z"),
        second_date: new Date("2025-01-01T00:00:00Z"),
        later_date: new Date("2025-02-01T00:00:00Z"),
        integer: 9007199254740993n,
        decimal: 9007199254740992,
        fraction: 1.5,
        one: 1n,
        zero: 0n,
        cycle,
        bytes: new Uint8Array([0, 15, 255]),
        nan: Number.NaN,
        infinity: Number.POSITIVE_INFINITY,
      },
    });
    const render = (expression) => renderer.render(node, `X{{ ${expression} }}X`).sql;
    for (const [expression, expected] of [
      ["first_map is equalto(second_map)", "True"],
      ["first_map is equalto(other_map)", "False"],
      ["first_map is equalto(first_set)", "False"],
      ["first_set is equalto(second_set)", "True"],
      ["first_set is equalto(other_set)", "False"],
      ["first_set is equalto([1, 2])", "False"],
      ["first_map is equalto({'a': 1, 'b': 2})", "False"],
      ["{'a': 1} is equalto({'b': 1})", "False"],
      ["true is equalto(one)", "True"],
      ["one is equalto(true)", "True"],
      ["zero is equalto(false)", "True"],
      ["nan | bool", "True"],
      ["first_date is equalto(second_date)", "True"],
      ["first_date is lessthan(later_date)", "True"],
      ["later_date is greaterthan(first_date)", "True"],
      ["integer is greaterthan(decimal)", "True"],
      ["one is lessthan(fraction)", "True"],
      ["fraction is greaterthan(one)", "True"],
      ["zero is greaterthan(-0.5)", "True"],
      ["one is lessthan(infinity)", "True"],
      ["one is greaterthan(-infinity)", "True"],
      ["2 is greaterthan(1)", "True"],
      ["1 is lessthan(2)", "True"],
      ["2 is equalto(2)", "True"],
      ["['a', 'A'] | sort(case_sensitive=true) | join(',')", "A,a"],
      ["['a', 'A'] | sort(case_sensitive=false) | join(',')", "a,A"],
      ["first_map | pprint", "{'a': 1, 'b': 2}"],
      ["first_set | pprint", "{1, 2}"],
      ["bytes | pprint", "bytes.fromhex('00 0f ff')"],
      ["cycle | pprint", "[...]"],
      ["nan | pprint", "nan"],
      ["infinity | pprint", "inf"],
      ["first_map | first", "b"],
      ["first_map | last", "a"],
      ["first_set | length", "2"],
      ["first_set | string", "{1, 2}"],
    ]) {
      assert.equal(render(expression), `X${expected}X`, expression);
    }
    for (const expression of ["first_date is lessthan(first_set)", "nan is lessthan(one)"]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("matches Python numeric tests for boolean values", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, `X{{ ${expression} }}X`).sql;
    for (const [expression, expected] of [
      ["true is number", "True"],
      ["false is number", "True"],
      ["true is integer", "False"],
      ["false is integer", "False"],
      ["true is odd", "True"],
      ["false is odd", "False"],
      ["true is even", "False"],
      ["false is even", "True"],
      ["[true, false, 1, 0] | select('odd') | list | tojson", "[true, 1]"],
      ["[true, false, 1, 0] | reject('even') | list | tojson", "[true, 1]"],
    ]) {
      assert.equal(render(expression), `X${expected}X`, expression);
    }
  });
});

test("compares equal and differently sized Jinja sequences and dates", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const context = {
      firstDate: new Date("2025-01-01T00:00:00Z"),
      sameDate: new Date("2025-01-01T00:00:00Z"),
      whole: 2n,
      decimal: 2,
      values: [1, 2, 3],
    };
    const render = (expression) => renderer.render(node, `X{{ ${expression} }}X`, context).sql;
    for (const [expression, expected] of [
      ["[1, 2] is ge([1, 2])", "True"],
      ["[1, 2] is gt([1])", "True"],
      ["[1] is lt([1, 2])", "True"],
      ["[[1], [3]] is gt([[1], [2]])", "True"],
      ["firstDate is le(sameDate)", "True"],
      ["firstDate is gt(sameDate)", "False"],
      ["whole is ge(decimal)", "True"],
      ["decimal is le(whole)", "True"],
      ["true is ge(1)", "True"],
      ["42 is filter", "False"],
      ["none is test", "False"],
      ["values is in('123')", "False"],
    ]) {
      assert.equal(render(expression), `X${expected}X`, expression);
    }
  });
});

test("parses integer bases and numeric separators like Jinja", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["0x2f", 99, 47, 47, 99],
      ["-0x2f", 99, -47, -47, 99],
      ["+0b_101", 99, 5, 45313, 99],
      ["0o17", 99, 15, 99, 99],
      ["1_000", 1000, 1000, 4096, 1000],
      ["1__000", 99, 99, 99, 99],
      ["_12", 99, 99, 99, 99],
      ["12_", 99, 99, 99, 99],
      ["1_2.5_0", 12, 12, 12, 12.5],
      ["1e1_0", 10000000000, 10000000000, 7696, 10000000000],
      ["0x_FF", 99, 255, 255, 99],
      ["0x__FF", 99, 99, 99, 99],
      ["-12.9", -12, -12, -12, -12.9],
      ["  +42  ", 42, 42, 66, 42],
      ["１２３", 123, 123, 291, 123],
      ["١٢٣", 123, 123, 291, 123],
      ["𝟙𝟚𝟛", 123, 123, 291, 123],
      ["１２.５", 12, 12, 12, 12.5],
      ["１２_３", 123, 123, 291, 123],
    ];
    for (const [value, decimal, automatic, hexadecimal, floating] of cases) {
      const render = (filter) => renderer.render(node, `{{ value | ${filter} }}`, { value }).sql;
      assert.equal(render("int(99)"), String(decimal), value);
      assert.equal(render("int(99, 0)"), String(automatic), value);
      assert.equal(render("int(99, 16)"), String(hexadecimal), value);
      assert.equal(render("float(99)"), String(floating), value);
    }
  });
});

test("formats small numbers in Python notation for string and pprint filters", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    for (const [value, expected] of [
      [0.0001, "0.0001"],
      [0.00001, "1e-05"],
      [-0.0000125, "-1.25e-05"],
      [Number.MIN_VALUE, "5e-324"],
      [-0, "-0.0"],
      [Number.NaN, "nan"],
      [Number.POSITIVE_INFINITY, "inf"],
    ]) {
      for (const filter of ["string", "pprint"]) {
        assert.equal(renderer.render(node, `X{{ value | ${filter} }}X`, { value }).sql, `X${expected}X`);
        assert.equal(renderer.render(node, `{{ [value] | ${filter} }}`, { value }).sql, `[${expected}]`);
      }
    }
  });
});

test("escapes nonprintable Unicode in Python string representations", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const cases = [
      ["\b\f\v", String.raw`'\x08\x0c\x0b'`],
      ["\u0085\u00a0\u00ad\u200d\u2028\ue000", String.raw`'\x85\xa0\xad\u200d\u2028\ue000'`],
      ["\u{f0000}", String.raw`'\U000f0000'`],
      ["\ud800", String.raw`'\ud800'`],
      ["\n\r\t", String.raw`'\n\r\t'`],
      ["a 😀", "'a 😀'"],
    ];
    for (const [value, expected] of cases) {
      assert.equal(renderer.render(node, "X{{ value | pprint }}X", { value }).sql, `X${expected}X`);
      assert.equal(renderer.render(node, "X{{ [value] | string }}X", { value }).sql, `X[${expected}]X`);
    }
  });
});

test("renders JSON, dates, and regular expressions through Jinja filters", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression) => renderer.render(node, `X{{ ${expression} }}X`).sql;
    assert.equal(render(`('{"id": 7}' | fromjson).id`), "X7X");
    assert.equal(render(`('2025-01-02T03:04:05Z' | as_datetime).getUTCFullYear()`), "X2025X");
    assert.equal(render(`'Orders' | regex_search('^orders$', 'i')`), "XTrueX");
    assert.equal(render(`'a1 a2' | regex_replace('a[0-9]', 'item')`), "Xitem itemX");
    assert.throws(() => render(`'{' | fromjson`), { code: "TEMPLATE_RENDER_ERROR" });
    assert.throws(() => render(`'value' | regex_search('[')`), { code: "TEMPLATE_RENDER_ERROR" });
  });
});

test("exposes consistent relation types for materializations", async () => {
  await fixture(({ discovered, node }) => {
    const target = discovered.nodes.find((entry) => entry.name === "orders");
    const renderer = new TemplateRenderer({ discovered });
    for (const [materialization, relationType] of [
      ["metric_view", "metric_view"],
      ["view", "view"],
      ["external", "view"],
      ["table_function", "view"],
      ["materialized_view", "materialized_view"],
      ["dictionary", "dictionary"],
      ["streaming_table", "streaming_table"],
      ["ephemeral", "cte"],
      ["incremental", "table"],
    ]) {
      target.config.materialized = materialization;
      node.config.materialized = materialization;
      assert.equal(renderer.render(node, "{{ this.type }} {{ ref('orders').type }}").sql, `${relationType} ${relationType}`, materialization);
    }
  });
});

test("formats scalar values and indentation options in Jinja", async () => {
  await fixture(({ discovered, node }) => {
    class IterableLength {
      *[Symbol.iterator]() {
        yield 1;
        yield 2;
      }
    }
    const renderer = new TemplateRenderer({
      discovered,
      contextOverrides: {
        array_view: new DataView(new ArrayBuffer(2)),
        iterable_length: new IterableLength(),
        big_width: 5n,
      },
    });
    const render = (expression) => renderer.render(node, `X{{ ${expression} }}X`).sql;
    for (const [expression, expected] of [
      ["'%r' | format(42)", "42"],
      ["'%c' | format('abc')", "a"],
      ["'%g' | format(12.5)", "12.5"],
      ["'%f' | format(1.5)", "1.500000"],
      ["'a\\nb' | indent(indentfirst=true)", "    a\n    b"],
      ["'a\\n\\nb' | indent(width=2, first=true, blank=true)", "  a\n  \n  b"],
      ["'invalid' | float(9)", "9"],
      ["[] | float(9)", "9"],
      ["{} | int(9)", "9"],
      ["'1234567890123456789012345' | int | pprint", "1234567890123456789012345"],
      ["array_view | length", "0"],
      ["iterable_length | length", "2"],
      ["'hi' | center(big_width)", "  hi "],
      ["[{'amount': 2}, {'amount': 3}] | sum(attribute='amount', start=4)", "9"],
      ["[1, 2] | sum(none, 3)", "6"],
      ["'abcdef' | truncate(length=3, killwords=true, end='!', leeway=0)", "ab!"],
    ]) {
      assert.equal(render(expression), `X${expected}X`, expression);
    }
  });
});

test("covers iterable, date, safe string, and empty input filter paths", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const iterable = new Set([3, 1]);
    const first = new Date("2024-01-02T00:00:00.000Z");
    const second = new Date("2024-01-01T00:00:00.000Z");
    const context = {
      iterable,
      first,
      second,
      dates: [first, second],
      values: [1n, 2n, 3n],
      empty: "",
      truth: false,
      mapping: new Map([
        ["z", 2],
        ["a", 1],
      ]),
      nullable: new Map([
        ["omit", null],
        ["keep", true],
      ]),
    };
    const render = (expression) => renderer.render(node, `X{{ ${expression} }}X`, context).sql;

    assert.equal(render("iterable | length"), "X2X");
    assert.equal(render("'alpha,beta' | split(',', -2) | join('|')"), "Xalpha|betaX");
    assert.equal(render("'alpha,beta' | split(',', 1) | join('|')"), "Xalpha|betaX");
    assert.equal(render("empty | lines | length"), "X0X");
    assert.equal(render("dates | min == second"), "XTrueX");
    assert.equal(render("values | sum(start=10)"), "X16X");
    assert.equal(render("mapping | dictsort(by='key') | map(attribute=0) | join(',')"), "Xa,zX");
    assert.equal(render("nullable | xmlattr(false)"), 'Xkeep="True"X');
    assert.equal(render("'one two three' | truncate(10, false, '~', 0)"), "Xone two~X");
    assert.equal(render("truth | truncate(4)"), "XX");
    assert.equal(render("'ababa' | replace(old='a', new='x', count=1)"), "XxbabaX");
    assert.equal(render("'abc' | center(7) | safe"), "X  abc  X");
    assert.equal(render("values | last | abs"), "X3X");
  });
});

test("covers collection equality and filter fallback results", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const dates = [new Date("2024-02-01T00:00:00.000Z"), new Date("2024-01-01T00:00:00.000Z")];
    const context = {
      aSet: new Set([1, 2]),
      sameSet: new Set([2, 1]),
      otherSet: new Set([1]),
      aMap: new Map([
        ["a", 1],
        ["b", 2],
      ]),
      sameMap: new Map([
        ["b", 2],
        ["a", 1],
      ]),
      otherMap: new Map([["a", 1]]),
      firstDate: dates[0],
      dates,
      sameDates: [dates[0], dates[0]],
      noValues: [],
      bigStart: 10n,
      bigInteger: 2n,
      numberInteger: 2,
      negativeBig: -12345678901234567890n,
      bigValues: [1n, 2n, 3n],
      boxed: new String("text"),
      symbolValue: Symbol("marker"),
      callableValue: function lookupValue() {},
      safeText: "<b>safe</b>",
      equalObject: { nested: [1, true] },
      sameObject: { nested: [1, true] },
      differentObject: { nested: [1, false] },
      emptySet: new Set(),
    };
    const render = (expression) => renderer.render(node, `X{{ ${expression} }}X`, context).sql;

    assert.equal(render("aSet is equalto(sameSet)"), "XTrueX");
    assert.equal(render("aSet is equalto(otherSet)"), "XFalseX");
    assert.equal(render("aMap is equalto(sameMap)"), "XTrueX");
    assert.equal(render("aMap is equalto(otherMap)"), "XFalseX");
    assert.equal(render("dates | max == firstDate"), "XTrueX");
    assert.equal(render("sameDates | max == firstDate"), "XTrueX");
    assert.equal(render("noValues | min is none"), "XFalseX");
    assert.equal(render("missing_value | pprint"), "XUndefinedX");
    assert.equal(render("boxed | pprint"), "X'text'X");
    assert.equal(render("symbolValue | pprint"), "X'Symbol(marker)'X");
    assert.equal(render("callableValue | pprint"), "X<function lookupValue>X");
    assert.equal(render("negativeBig | abs"), "X12345678901234567890X");
    assert.equal(render("negativeBig | round"), "X-12345678901234567890X");
    assert.equal(render("[bigInteger, numberInteger] | sort | join(',')"), "X2,2X");
    assert.equal(render("bigValues | sum(start=bigStart)"), "X16X");
    assert.equal(render("aSet | sum"), "X3X");
    assert.equal(render("aMap | join(',')"), "Xa,bX");
    assert.equal(render("aSet | pprint"), "X{1, 2}X");
    assert.equal(render("emptySet | pprint"), "Xset()X");
    assert.equal(render("equalObject is equalto(sameObject)"), "XTrueX");
    assert.equal(render("equalObject is equalto(differentObject)"), "XFalseX");
    assert.equal(render("(1.25 | round(1, 'ceil'))"), "X1.3X");
    assert.equal(render("(100000000000000000000 | round(0))"), "X100000000000000000000X");
    assert.equal(render("safeText | safe | center(13)"), "X <b>safe</b> X");
    assert.equal(render("missing_value | center(5)"), "X     X");
    assert.equal(render("missing_value | replace('x', 'y')"), "XX");
    assert.equal(render("'abc' | urlize"), "XabcX");
    assert.equal(render("safeText | safe | urlize"), "X<b>safe</b>X");
    assert.equal(render("{name: 'dbt', absent: none} | xmlattr"), 'X name="dbt"X');
    assert.equal(render("'zz' | int(base=36)"), "X1295X");
    assert.equal(render("missing_value | first"), "XX");
    assert.equal(render("missing_value | last"), "XX");
    assert.equal(render("'' | title"), "XX");
    assert.equal(render("'a b' | wordwrap"), "Xa bX");
    assert.equal(render("'--abcdefgh' | wordwrap(5)"), "X--abc\ndefghX");
    assert.equal(render("{'a': 1, 'b': 2} | dictsort(false, 'value', true) | map(attribute=0) | join(',')"), "Xb,aX");
    assert.equal(render("[1, 2, 3] | batch(linecount=2, fill_with=0) | map('join', ':') | join(';')"), "X1:2;3:0X");
    assert.equal(render("[1, 2, 3] | slice(slices=2, fill_with=0) | map('join', ':') | join(';')"), "X1:2;3:0X");
    assert.equal(render("'abcdef' | truncate(4, false, '~', 0)"), "Xabc~X");
    assert.throws(() => render("'x' | default('a', true, false)"), { code: "TEMPLATE_RENDER_ERROR" });
    assert.equal(render("'a  b' | split(maxsplits=0) | join('|')"), "Xa  bX");
    assert.equal(render("'ab cd' | truncate(4, false, '~', 0)"), "Xab~X");
    assert.equal(render("'abc' | split('', 2) | join('|')"), "Xa|b|cX");
    assert.equal(render("'abc' | split('x', 2) | join('|')"), "XabcX");
  });
});

test("renders positional filter options and native iterable values", async () => {
  await fixture(({ discovered, node }) => {
    class NamedValues {
      label = "letters";
      *[Symbol.iterator]() {
        yield "a";
        yield "b";
      }
    }
    const values = {
      items: [{ id: "A" }, { id: "B" }],
      iterable: new NamedValues(),
      date: new Date("2024-01-01T00:00:00Z"),
      boxed: new String("item"),
      safe: new nunjucks.runtime.SafeString("true"),
      mapping: new Map([
        ["z", 1],
        ["a", 2],
      ]),
      emptyMapping: new Map(),
    };
    const renderer = new TemplateRenderer({ discovered });
    for (const [expression, expected] of [
      ["items | join('|', 'id')", "A|B"],
      ["items | join(attribute='id', d='|')", "A|B"],
      ["iterable | length", "2"],
      ["date | length", "0"],
      ["mapping | pprint", "{'a': 2, 'z': 1}"],
      ["emptyMapping | pprint", "{}"],
      ["none | xmlattr", ""],
      ["[1, 2] | xmlattr", ""],
      ["'a\\nb' | indent(2, true)", "  a\n  b"],
      ["none | indent('--', true, true)", "--"],
      ["boxed | pluralize('s')", "s"],
      ["safe | as_text", "true"],
    ]) {
      assert.equal(renderer.render(node, `X{{ ${expression} }}X`, values).sql, `X${expected}X`, expression);
    }
  });
});

test("renders collection values consistently in text filters", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const context = {
      items: ["a", "B", null, true],
      mapping: { b: 2, A: 1 },
      nested: [{ id: 1 }, ["X", false]],
      mapped: new Map([["x", [1, true]]]),
      uniqueValues: new Set(["a", "b"]),
    };
    for (const [expression, expected] of [
      ["items | capitalize", "['a', 'b', none, true]"],
      ["mapping | upper", "{'B': 2, 'A': 1}"],
      ["nested | lower", "[{'id': 1}, ['x', false]]"],
      ["mapping | safe", "{'b': 2, 'A': 1}"],
      ["items | escape", "[&#39;a&#39;, &#39;B&#39;, None, True]"],
      ["mapping | forceescape", "{&#39;b&#39;: 2, &#39;A&#39;: 1}"],
      ["items | center(24)", " ['a', 'B', None, True] "],
      ["mapping | replace('A', 'x')", "{'b': 2, 'x': 1}"],
      ["items | urlize", "[&#39;a&#39;, &#39;B&#39;, None, True]"],
      ["nested | string", "[{'id': 1}, ['X', False]]"],
      ["mapped | string", "{'x': [1, True]}"],
      ["uniqueValues | string", "{'a', 'b'}"],
      ["mapped | safe", "{'x': [1, True]}"],
      ["uniqueValues | safe", "{'a', 'b'}"],
    ]) {
      assert.equal(renderer.render(node, `X{{ ${expression} }}X`, context).sql, `X${expected}X`, expression);
    }
    assert.equal(renderer.render(node, "{{ value | string }}", { value: new Set() }).sql, "set()");
    assert.equal(renderer.render(node, "{{ value | string }}", { value: [undefined, null] }).sql, "[Undefined, None]");
  });
});

test("propagates iterator failures from Jinja collection helpers", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const broken = {
      [Symbol.iterator]() {
        return {
          next() {
            throw new Error("iterator failed");
          },
        };
      },
    };
    for (const expression of ["set(broken)", "zip(broken, [1])"]) {
      assert.throws(() => renderer.render(node, `{{ ${expression} }}`, { broken }), /iterator failed/, expression);
    }
    assert.equal(renderer.render(node, "{{ set(broken, default='fallback') }}|{{ zip(broken, default='fallback') }}", { broken }).sql, "fallback|fallback");
    assert.equal(renderer.render(node, "{{ set(1) is none }}|{{ zip(1) is none }}|{{ zip() | length }}").sql, "True|True|0");
  });
});

test("keeps debug output usable when context values are inaccessible or oversized", async () => {
  const previous = process.env.DBT_ENGINE_MACRO_DEBUGGING;
  process.env.DBT_ENGINE_MACRO_DEBUGGING = "write";
  try {
    await fixture(({ discovered, node }) => {
      const renderer = new TemplateRenderer({ discovered });
      const inaccessible = Object.defineProperty({}, "value", {
        enumerable: true,
        get() {
          throw new Error("unavailable");
        },
      });
      const opaque = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error("unavailable");
          },
        },
      );
      const manyKeys = Object.fromEntries(Array.from({ length: 105 }, (_, index) => [`key${index}`, index]));
      const payload = {
        inaccessible,
        opaque,
        manyKeys,
        invalidDate: new Date(NaN),
        infinite: Infinity,
        nested: { a: { b: { c: { value: 1 } } } },
        comment: "text */ select 1",
        access_token: "private-value",
      };
      const sql = renderer.render(node, "{{ debug() }}", { payload }).sql;
      const snapshot = JSON.parse(sql.slice(sql.indexOf("\n") + 1, sql.lastIndexOf("\n*/")));
      assert.equal(snapshot.payload.inaccessible.value, "[unavailable]");
      assert.equal(snapshot.payload.opaque, "[unavailable]");
      assert.equal(snapshot.payload.manyKeys.__truncated_keys__, 5);
      assert.equal(snapshot.payload.invalidDate, "[Invalid Date]");
      assert.equal(snapshot.payload.infinite, "Infinity");
      assert.equal(snapshot.payload.access_token, "*****");
      assert.doesNotMatch(sql, /private-value/);
      assert.doesNotMatch(sql.slice(0, -3), /\*\//);
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_ENGINE_MACRO_DEBUGGING;
    else process.env.DBT_ENGINE_MACRO_DEBUGGING = previous;
  }
});

test("resolves sequence attributes and orders mixed numeric values in templates", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const values = [2n, -1.5, Infinity, -2n, 0, 1.5, -Infinity, -1n];
    const context = {
      values,
      words: ["éclair", "go"],
      records: [
        ["a", "b"],
        ["c", "d"],
      ],
      nan: NaN,
      big: 1n,
    };
    const render = (expression) => renderer.render(node, `X{{ ${expression} }}X`, context).sql;
    assert.equal(render("words | map(attribute=-1) | join(',')"), "Xr,oX");
    assert.equal(render("words | map(attribute='length') | join(',')"), "X6,2X");
    assert.equal(render("records | map(attribute=-2) | join(',')"), "Xa,cX");
    assert.equal(render("values | sort | pprint"), "X[-inf, -2, -1.5, -1, 0, 1.5, 2, inf]X");
    assert.equal(render("[nan, 1] | sort | pprint"), "X[nan, 1]X");
    for (const expression of ["[nan, big] | sort", "[big, nan] | sort"]) {
      assert.throws(() => render(expression), { code: "TEMPLATE_RENDER_ERROR" }, expression);
    }
  });
});

test("formats mappings in key order and handles scalar collection filters", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const render = (expression, context = {}) => renderer.render(node, `X{{ ${expression} }}X`, context).sql;
    assert.equal(render("value | pprint", { value: { zebra: 2, apple: 1 } }), "X{'apple': 1, 'zebra': 2}X");
    assert.equal(
      render("value | pprint", {
        value: new Map([
          ["zebra", 2],
          ["apple", 1],
        ]),
      }),
      "X{'apple': 1, 'zebra': 2}X",
    );
    for (const value of [null, false, 42]) assert.equal(render("value | length", { value }), "X0X");
    assert.equal(render("value | first", { value: [] }), "XX");
    assert.equal(render("value | attr('name')", { value: null }), "XX");
    assert.equal(render("value | attr('name')", { value: { name: "order" } }), "XX");
  });
});

test("preserves row names and fills missing column types in query result transformations", async () => {
  await fixture(async ({ discovered, node }) => {
    const adapter = {
      type: "duckdb",
      execute: async (sql) =>
        sql === "left"
          ? {
              columns: ["id", "name"],
              rows: [
                [1, "A"],
                [2, "B"],
                [3, "C"],
              ],
              rowCount: 3,
            }
          : { columns: ["key", "name"], columnTypes: ["INTEGER"], rows: [[1, "X"]], rowCount: 1 },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    let tables;
    await renderer.renderExecuting(node, "{{ capture(run_query('left'), run_query('right')) }}", {
      capture: (left, right) => {
        tables = { left, right };
        return "";
      },
    });
    const options = (values) => ({ __keywords: true, ...values });
    const named = tables.left.rename(options({ row_names: ["First Row", "Second Row"] }));
    assert.deepEqual(named.row_names, ["First Row", "Second Row", null]);
    const renamed = named.rename(options({ row_names: { "First Row": "New Name", missing: "Ignored" } }));
    assert.deepEqual(renamed.row_names, ["New Name", "Second Row", null]);
    assert.deepEqual(renamed.select(["name"]).row_names, ["New Name", "Second Row", null]);
    assert.throws(() => renamed.rename(options({ slug_rows: true })), { code: "INVALID_QUERY_RESULT_RENAME" });
    assert.deepEqual(renamed.limit(2).rename(options({ slug_rows: true })).row_names, ["new_name", "second_row"]);
    const joined = tables.left.join(tables.right, options({ left_key: "id", right_key: "key", full_outer: true }));
    assert.deepEqual(joined.column_names, ["id", "name", "key", "name2"]);
    assert.deepEqual(joined.column_types(), ["unknown", "unknown", "INTEGER", "unknown"]);
    assert.deepEqual(
      joined.rows.map((row) => [...row]),
      [
        [1, "A", 1, "X"],
        [2, "B", null, null],
        [3, "C", null, null],
      ],
    );
  });
});

test("uses project and node defaults without a warehouse profile", async () => {
  await fixture(({ discovered, node }) => {
    node.schema = "development";
    const renderer = new TemplateRenderer({ discovered });
    assert.equal(renderer.render(node, "{{ var('project_value') }}|{{ var.has_var('project_value') }}|{{ var.has_var('absent') }}").sql, "7|True|False");
    assert.equal(
      renderer.render(node, "{{ generate_schema_name(none) }}|{{ generate_schema_name(' sales ') }}|{{ generate_schema_name_for_env('sales') }}").sql,
      "development|development_sales|development",
    );
    assert.equal(renderer.render(node, "{{ adapter.get_relation(none, 'sales', 'orders').identifier }}").sql, "orders");
    assert.throws(() => renderer.render(node, "{{ info_schema('tables') }}"), {
      code: "TEMPLATE_RENDER_ERROR",
      message: /Information Schema view.*not available/,
    });
  });
});

test("uses default filter options for empty and ordered values", async () => {
  await fixture(({ discovered, node }) => {
    const renderer = new TemplateRenderer({ discovered });
    const mapping = new Map([
      ["alpha", 1],
      ["beta", 2],
    ]);
    assert.equal(renderer.render(node, "{{ value | pprint }}", { value: mapping }).sql, "{'alpha': 1, 'beta': 2}");
    assert.equal(renderer.render(node, "{{ value | pprint }}", { value: { alpha: 1, beta: 2, aardvark: 3 } }).sql, "{'aardvark': 3, 'alpha': 1, 'beta': 2}");
    assert.equal(renderer.render(node, "[{{ value | map | list | length }}]", { value: "" }).sql, "[0]");
    assert.equal(renderer.render(node, "{{ value | truncate }}", { value: "short text" }).sql, "short text");
    assert.equal(renderer.render(node, "{{ value | indent }}", { value: "first\nsecond" }).sql, "first\n    second");
    assert.throws(() => renderer.render(node, "{{ value | sort(true, true, 'name') }}", { value: undefined }), {
      code: "TEMPLATE_RENDER_ERROR",
    });
  });
});

test("executes identical run_query calls once per render", async () => {
  await fixture(async ({ discovered, node }) => {
    const queries = [];
    const adapter = {
      type: "duckdb",
      execute: async (sql) => {
        queries.push(sql);
        return { columns: ["value"], rows: [[7]], rowCount: 1 };
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    const rendered = await renderer.renderExecuting(node, "{{ run_query('select 7').rows[0][0] }}|{{ run_query(' select 7 ').rows[0][0] }}");
    assert.equal(rendered.sql, "7|7");
    assert.deepEqual(queries, ["select 7"]);
    assert.deepEqual(rendered.runQueries, ["select 7"]);
  });
});

test("returns a fallback statement code for SQL beginning with a comment", async () => {
  await fixture(async ({ discovered, node }) => {
    const queries = [];
    const adapter = {
      type: "duckdb",
      execute: async (sql) => {
        queries.push(sql);
        return { columns: ["value"], rows: [[7]], rowCount: 1 };
      },
    };
    const renderer = new TemplateRenderer({ discovered, adapter, execute: true });
    const source = [
      "{% call statement('commented', fetch_result=true, auto_begin=false) %}-- explanation\nselect 7{% endcall %}",
      "{{ load_result('commented').response.code }}|{{ load_result('commented').response.rows_affected }}",
      "|{{ load_result('commented').table.rows[0].value }}",
    ].join("");
    const rendered = await renderer.renderExecuting(node, source);
    assert.equal(rendered.sql, "OK|1|7");
    assert.deepEqual(queries, ["-- explanation\nselect 7"]);
  });
});

test("keeps generic test configuration ahead of inline configuration", async () => {
  await fixture(async ({ root }) => {
    await writeFile(
      path.join(root, "models", "properties.yml"),
      [
        "version: 2",
        "models:",
        "  - name: report",
        "    columns:",
        "      - name: id",
        "        data_tests:",
        "          - not_null:",
        "              config:",
        "                severity: warn",
        "                where: id > 0",
      ].join("\n"),
    );
    const discovered = await discoverProject(await loadProject(root), { partialParse: false });
    const node = discovered.nodes.find((entry) => entry.testType === "generic");
    assert.ok(node);
    const renderer = new TemplateRenderer({ discovered });
    const source = "{{ config(severity='error', where='id < 0') }}{{ config.get('severity') }}|{{ config.require('where') }}";
    assert.equal(renderer.render(node, source).sql, "warn|id > 0");
  });
});
