import assert from "node:assert/strict";
import test from "node:test";
import { mergeGrantsConfig } from "../dist/project/grants-config.js";

test("merges, replaces, and appends grant recipients", () => {
  assert.equal(mergeGrantsConfig(undefined, undefined), undefined);
  assert.deepEqual(mergeGrantsConfig({ select: "reader", insert: ["writer"] }, undefined), { select: ["reader"], insert: ["writer"] });
  assert.deepEqual(
    mergeGrantsConfig({ select: ["reader", "analyst"], insert: "writer" }, { "+select": ["analyst", "finance"], insert: "loader", "+delete": "admin" }),
    {
      select: ["reader", "analyst", "finance"],
      insert: ["loader"],
      delete: ["admin"],
    },
  );
  assert.deepEqual(mergeGrantsConfig(undefined, {}), {});
  assert.deepEqual(mergeGrantsConfig({ select: "reader" }, { select: [] }), { select: [] });
});

test("reports invalid grant mappings and recipients", () => {
  for (const value of [null, [], "reader", 42, { " + ": "" }, { "+": "reader" }, { select: null }, { select: ["reader", 1] }, { select: " " }]) {
    assert.throws(() => mergeGrantsConfig(undefined, value), { code: "INVALID_GRANTS_CONFIG" });
  }
  assert.throws(() => mergeGrantsConfig({ select: false }, {}), { code: "INVALID_GRANTS_CONFIG" });
});
