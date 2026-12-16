import assert from "node:assert/strict";
import test from "node:test";
import { DBT_MAN_SCHEMA_NAMES, getDbtManSchema } from "../dist/project/man-schemas.js";

test("returns independent schemas for each supported configuration file", () => {
  assert.deepEqual(DBT_MAN_SCHEMA_NAMES, ["selector", "schema", "project", "profile", "dbt_cloud", "packages", "dependencies", "telemetry", "catalogs"]);
  for (const name of DBT_MAN_SCHEMA_NAMES) {
    const schema = getDbtManSchema(name);
    assert.equal(schema.type, "object", name);
    const copy = getDbtManSchema(name);
    schema.type = "array";
    assert.equal(copy.type, "object", name);
    assert.equal(getDbtManSchema(name).type, "object", name);
    assert.equal(getDbtManSchema(name, true).type, "object", name);
  }
  for (const name of ["unknown", "constructor", "__proto__"]) assert.equal(getDbtManSchema(name), undefined);
});

test("allows Jinja values before transformation while retaining schema constraints", () => {
  const project = getDbtManSchema("project");
  const pre = getDbtManSchema("project", true);
  assert.deepEqual(project.properties["config-version"], { type: "integer", minimum: 2, maximum: 3 });
  assert.deepEqual(pre.properties["config-version"].anyOf, [project.properties["config-version"], { type: "string" }]);
  assert.deepEqual(pre.properties.name, { type: "string" });
  assert.deepEqual(project.required, ["name"]);
  const selector = getDbtManSchema("selector");
  assert.ok(selector.definitions.SelectorDefinition.oneOf);
  assert.deepEqual(selector.definitions.SelectorComposite.properties.intersection.minItems, 1);
  assert.ok(getDbtManSchema("selector", true).definitions.SelectorDefinition.anyOf);
  assert.deepEqual(getDbtManSchema("packages"), getDbtManSchema("dependencies"));
  assert.ok(getDbtManSchema("catalogs").properties.catalogs.items.properties.type.enum.includes("iceberg_rest"));
});
