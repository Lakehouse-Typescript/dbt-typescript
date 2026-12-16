import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import test from "node:test";
import { parsePropertyYaml, parseUnrenderedPropertyYaml } from "../dist/project/yaml-parse.js";
import { PropertyYamlParser } from "../dist/project/yaml-parser.js";

const files = [
  { filePath: "models/a.yml", source: "version: 2\nmodels: [{name: a}]", rawSource: "version: 2\nmodels: [{name: a}]" },
  { filePath: "models/b.yml", source: "models: [", rawSource: "models: [" },
  { filePath: "models/c.yml", source: "version: 2\nmodels: [{name: c}]" },
];

test("preserves expressions while masking Jinja statements and comments in property YAML", () => {
  const source = [
    "{% set owner = 'finance' %}",
    "version: 2",
    "{# a comment\nwith multiple lines #}",
    "models:",
    "  - name: \"{{ var('model') }}\"",
    '    meta: {owner: "{{ owner }}", nested: [1, true, null]}',
  ].join("\n");
  assert.deepEqual(parseUnrenderedPropertyYaml(source), {
    version: 2,
    models: [{ name: "{{ var('model') }}", meta: { owner: "{{ owner }}", nested: [1, true, null] } }],
  });
  for (const invalid of ["models: [", "[one, two]", "null"]) assert.equal(parseUnrenderedPropertyYaml(invalid), undefined);
  assert.throws(() => parsePropertyYaml("name: first\nname: second", "models/schema.yml"), { code: "INVALID_PROPERTY_YAML" });
});

test("parses property YAML consistently with and without workers", async () => {
  const serial = new PropertyYamlParser(false);
  const parallel = new PropertyYamlParser(true);
  try {
    assert.equal((await parallel.parse([])).size, 0);
    const expected = await serial.parse(files);
    const actual = await parallel.parse(files);
    assert.deepEqual(actual, expected);
    assert.equal(actual.get("models/b.yml").error.code, "INVALID_PROPERTY_YAML");
    assert.equal(actual.get("models/a.yml").unrenderedValue.models[0].name, "a");
  } finally {
    await Promise.all([serial.close(), parallel.close()]);
  }
});

test("reports an unexpected worker exit to subsequent callers", { skip: availableParallelism() < 2 }, async () => {
  const parser = new PropertyYamlParser(true);
  try {
    await parser.parse(files);
    await parser.workers[0].worker.terminate();
    await assert.rejects(parser.parse(files), { code: "YAML_PARSE_WORKER" });
  } finally {
    await parser.close();
  }
});

test("reports worker errors and failed message delivery", { skip: availableParallelism() < 2 }, async (t) => {
  for (const mode of ["error", "message", "post"]) {
    const parser = new PropertyYamlParser(true);
    try {
      await parser.parse(files);
      const worker = parser.workers[0].worker;
      if (mode === "error") worker.emit("error", new Error("worker failed"));
      else if (mode === "message") worker.emit("message", { id: -1 });
      else
        t.mock.method(worker, "postMessage", () => {
          throw new Error("message failed");
        });
      await assert.rejects(parser.parse(files), (error) => error.code === "YAML_PARSE_WORKER", mode);
    } finally {
      await parser.close();
    }
  }
});
