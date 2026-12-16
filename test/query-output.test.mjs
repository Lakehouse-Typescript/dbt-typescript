import assert from "node:assert/strict";
import test from "node:test";
import { queryRowsForJson, queryRowsForTable } from "../dist/cli/query-output.js";

test("prints safe integer values as numbers when the adapter reports an integer column", () => {
  assert.deepEqual(queryRowsForTable(["id", "label", "large_id"], [["3", "3", "9007199254740993"]], ["BIGINT", "VARCHAR", "INT8"]), [
    { id: 3, label: "3", large_id: "9007199254740993" },
  ]);
});

test("keeps JSON values serializable and preserves large integer precision", () => {
  assert.deepEqual(
    queryRowsForJson(["id", "large_id", "created_at"], [[3n, 9007199254740993n, new Date("2026-01-02T03:04:05.000Z")]], ["BIGINT", "BIGINT", "TIMESTAMP"]),
    [{ id: "3", large_id: "9007199254740993", created_at: "2026-01-02T03:04:05.000Z" }],
  );
});

test("keeps unsafe integer strings intact for table output", () => {
  assert.deepEqual(queryRowsForTable(["id"], [["9007199254740993"]], ["BIGINT"]), [{ id: "9007199254740993" }]);
});

test("keeps values unchanged when column types are unavailable", () => {
  assert.deepEqual(queryRowsForTable(["id"], [["3"]]), [{ id: "3" }]);
});
