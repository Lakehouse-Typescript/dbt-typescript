import assert from "node:assert/strict";
import test from "node:test";
import nunjucks from "nunjucks";
import { installJinjaExtensions } from "../dist/core/jinja-extensions.js";

function environment() {
  const env = new nunjucks.Environment(null, { autoescape: true });
  installJinjaExtensions(env);
  return env;
}

test("scopes with assignments and evaluates do expressions", () => {
  const env = environment();
  installJinjaExtensions(env);
  const template = "{% set x = 9 %}{% with x=2, y=3 %}{{ x + y }}{% endwith %}|{{ x }}" + '|{% set xs = [] %}{% do xs.push(7) %}{{ xs|join(",") }}';
  assert.equal(env.renderString(template), "5|9|7");
  assert.equal(env.renderString("{% with %}ok{% endwith %}"), "ok");
});

test("restores escaping after nested autoescape blocks and errors", () => {
  const env = environment();
  assert.equal(
    env.renderString("{{ value }}|{% autoescape false %}{{ value }}|{% autoescape true %}{{ value }}{% endautoescape %}{% endautoescape %}|{{ value }}", {
      value: "<x>",
    }),
    "&lt;x&gt;|<x>|&lt;x&gt;|&lt;x&gt;",
  );
  assert.throws(
    () =>
      env.renderString("{% autoescape false %}{{ fail() }}{% endautoescape %}", {
        fail() {
          throw new Error("failed");
        },
      }),
    /failed/,
  );
  assert.equal(env.renderString("{{ value }}", { value: "<x>" }), "&lt;x&gt;");
});

test("filters loops and exposes loop metadata and change detection", () => {
  const env = environment();
  const template =
    '{% for x in xs if x > 1 %}{{ loop.index }}:{{ x }}:{{ loop.previtem|default("-") }}:{{ loop.nextitem|default("-") }}:{{ loop.cycle("a","b") }}:{{ loop.changed(x) }};{% else %}empty{% endfor %}';
  assert.equal(env.renderString(template, { xs: [1, 2, 3, 3, 4] }), "1:2:-:3:a:true;2:3:2:3:b:true;3:3:3:4:a:false;4:4:3:-:b:true;");
  assert.equal(env.renderString(template, { xs: [0, 1] }), "empty");
  const tuples = "{% for k,v in obj if v > 1 %}{{ k }}={{ v }};{% else %}empty{% endfor %}";
  assert.equal(env.renderString(tuples, { obj: { a: 1, b: 2, c: 3 } }), "b=2;c=3;");
  assert.equal(
    env.renderString(tuples, {
      obj: new Map([
        ["a", 1],
        ["b", 2],
      ]),
    }),
    "b=2;",
  );
  assert.equal(env.renderString("{% for x in xs %}{{ x }}{% endfor %}", { xs: new Set(["a", "b"]) }), "ab");
  assert.equal(env.renderString("{% for x in xs %}{{ x }}{% endfor %}", { xs: "ab" }), "ab");
});

test("break and continue apply to the nearest loop", () => {
  const env = environment();
  const template = "{% for x in xs %}{% if x == 2 %}{% continue %}{% endif %}{{ x }}{% if x == 3 %}{% break %}{% endif %}{% endfor %}";
  assert.equal(env.renderString(template, { xs: [1, 2, 3, 4] }), "13");
  assert.equal(env.renderString("{% for x in [1,2] %}{% for y in [1,2,3] %}{{ x }}{{ y }}{% break %}{% endfor %};{% endfor %}"), "11;21;");
});

test("rejects malformed extension and loop syntax", () => {
  const env = environment();
  for (const template of [
    "{% do 1 2 %}",
    "{% with x 1 %}x{% endwith %}",
    "{% with x=1 y=2 %}x{% endwith %}",
    "{% autoescape true false %}x{% endautoescape %}",
    "{% break %}",
    "{% continue 1 %}",
    "{% for 1 in xs %}x{% endfor %}",
    "{% for x in xs %}{% break 1 %}{% endfor %}",
  ])
    assert.throws(() => env.renderString(template), undefined, template);
});

test("renders recursive loops with depth and nested children", () => {
  const env = environment();
  const template =
    "{% for item in tree recursive %}{{ loop.depth }}:{{ item.name }}{% if item.children | length %}[{{ loop(item.children) }}]{% endif %};{% endfor %}";
  assert.equal(env.renderString(template, { tree: [{ name: "a", children: [{ name: "b", children: [] }] }] }), "1:a[2:b;];");
});

test("renders the else block of empty recursive loops", () => {
  const env = environment();
  assert.equal(env.renderString("{% for item in tree recursive %}{{ item }}{% else %}empty{% endfor %}", { tree: [] }), "empty");
  assert.equal(env.renderString("{% for item in tree if item > 2 recursive %}{{ item }}{% else %}empty{% endfor %}", { tree: [1, 2] }), "empty");
});

test("iterates mappings, generators and filtered tuples with loop metadata", () => {
  const env = environment();
  function* values() {
    yield 1;
    yield 2;
    yield 3;
  }
  assert.equal(env.renderString("{% for x in xs if x > 1 %}{{ loop.revindex }}:{{ x }};{% endfor %}", { xs: values() }), "2:2;1:3;");
  assert.equal(env.renderString("{% for key in obj %}{{ key }};{% endfor %}", { obj: { a: 1, b: 2 } }), "a;b;");
  assert.equal(
    env.renderString("{% for key,value in obj %}{{ loop.changed(value) }}:{{ key }}={{ value }};{% endfor %}", { obj: { a: 1, b: 1, c: 2 } }),
    "true:a=1;false:b=1;true:c=2;",
  );
  assert.equal(env.renderString("{% for x in xs %}{{ x }}{% else %}empty{% endfor %}", { xs: null }), "empty");
});

test("applies break and continue within recursive loops", () => {
  const env = environment();
  const template = [
    "{% for item in tree recursive %}",
    "{% if item.skip %}{% continue %}{% endif %}",
    "{% if item.stop %}{% break %}{% endif %}",
    "{{ loop.depth }}:{{ item.name }}",
    "{% if item.children %}[{{ loop(item.children) }}]{% endif %};",
    "{% endfor %}",
  ].join("");
  const tree = [
    { name: "a", children: [{ name: "skip", skip: true }, { name: "b" }, { stop: true }, { name: "hidden" }] },
    { name: "c" },
    { stop: true },
    { name: "hidden" },
  ];
  assert.equal(env.renderString(template, { tree }), "1:a[2:b;];1:c;");
});

test("exposes recursive loop metadata and handles empty filtered children", () => {
  const env = environment();
  const template = [
    "{% for item in tree if item.visible recursive %}",
    "{{ loop.index }}:{{ loop.cycle('a','b') }}:{{ loop.changed(item.name) }}",
    "{% if item.children %}[{{ loop(item.children) }}]{% endif %};",
    "{% else %}empty{% endfor %}",
  ].join("");
  assert.equal(
    env.renderString(template, {
      tree: [
        { name: "a", visible: true, children: [{ visible: false }] },
        { name: "a", visible: true },
      ],
    }),
    "1:a:true[empty];2:b:false;",
  );
});

test("handles loop values across mappings, iterators, and incomplete tuples", () => {
  const env = environment();
  const pairs = "{% for key, value in items recursive %}{{ key }}={{ value | default('missing') }};{% else %}empty{% endfor %}";
  assert.equal(
    env.renderString(pairs, {
      items: new Map([
        ["a", 1],
        ["b", 2],
      ]),
    }),
    "a=1;b=2;",
  );
  assert.equal(env.renderString(pairs, { items: [null, 3, ["a", 2]] }), "=missing;=missing;a=2;");
  assert.equal(env.renderString(pairs, { items: 42 }), "empty");
  function* entries() {
    yield ["a", 1];
    yield ["b", 2];
  }
  assert.equal(env.renderString(pairs, { items: entries() }), "a=1;b=2;");
  assert.throws(() => env.renderString("{% for x in [1] recursive %}{{ loop.cycle() }}{% endfor %}"), /no items for cycling/);
});

test("exposes loop helper behavior for missing and out-of-range entries", () => {
  const env = environment();
  const map = new Map([["a", 1]]);
  assert.equal(env.__dbtJinjaLoopItemAt(map, 0, false), "a");
  assert.deepEqual(env.__dbtJinjaLoopItemAt(map, 0, true), ["a", 1]);
  assert.equal(env.__dbtJinjaLoopItemAt(map, 1, true), undefined);
  assert.equal(env.__dbtJinjaLoopItemAt({ a: 1 }, 1, true), undefined);
  assert.equal(env.__dbtJinjaLoopItemAt("abc", -1, false), undefined);
  assert.equal(env.__dbtJinjaLoopItemAt(null, 0, false), undefined);
  assert.deepEqual(
    env.__dbtJinjaFilterLoop(42, () => true, false),
    [],
  );
});
