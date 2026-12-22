import assert from "node:assert/strict";
import test from "node:test";
import nunjucks from "nunjucks";
import { installJinjaExtensions } from "../dist/core/jinja-extensions.js";

function environment() {
  const env = new nunjucks.Environment(null, { autoescape: false });
  installJinjaExtensions(env);
  return env;
}

test("renders Python collection methods and unpacked dictionary entries", () => {
  const env = environment();
  const values = { alpha: 1, beta: 2 };
  assert.equal(env.renderString("{% for key, value in values.items() %}{{ key }}={{ value }};{% endfor %}", { values }), "alpha=1;beta=2;");
  assert.equal(
    env.renderString("{{ values.get('missing', 'fallback') }}|{{ name.upper() }}|{{ '-'.join(parts) }}", {
      values,
      name: "hello",
      parts: ["a", "b"],
    }),
    "fallback|HELLO|a-b",
  );
  assert.equal(env.renderString("{% do parts.extend(['c']) %}{{ parts[-1] }}", { parts: ["a", "b"] }), "c");
  assert.equal(env.renderString("{{ '  Hello  '.strip().lower() }}|{{ 'a,b'.split(',')|join('-') }}"), "hello|a-b");
});

test("renders Python values and formats tuples", () => {
  const env = environment();
  assert.equal(env.renderString("{{ [1, 2, 3] }}|{{ obj }}|{{ none }}|{{ true }}|{{ false }}", { obj: { a: "x" } }), "[1, 2, 3]|{'a': 'x'}|None|True|False");
  assert.equal(env.renderString("{{ '%s-%s' % ('a', 'b') }}|{{ '%(name)s' % obj }}", { obj: { name: "hello" } }), "a-b|hello");
  assert.equal(env.renderString("{{ -5 % 3 }}|{{ 5 % -3 }}|{{ '%r' % 'hello' }}"), "1|-1|'hello'");
  assert.throws(() => env.renderString("{{ '%s-%s' % 'a' }}"), /format arguments/);
});

test("accepts Jinja tests with space-separated arguments", () => {
  const env = environment();
  env.addTest("none", (value) => value === null);
  assert.equal(env.renderString("{{ 6 is divisibleby 3 }}|{{ 5 is not divisibleby 3 }}|{{ 6 is divisibleby(-3) }}"), "True|True|True");
  assert.equal(
    env.renderString("{% if value is divisibleby divisor and value is not none %}yes{% endif %}", {
      value: 12,
      divisor: 4,
    }),
    "yes",
  );
});
