import assert from "node:assert/strict";
import test from "node:test";
import { incrementalMergeUpdateColumns, resolveIncrementalPredicates } from "../dist/adapter/incremental-config.js";

test("uses all model columns when no merge column config is provided", () => {
  const columns = ["id", "name", "updated_at"];
  assert.deepEqual(incrementalMergeUpdateColumns(columns), columns);
  assert.deepEqual(incrementalMergeUpdateColumns(columns, {}), columns);
});

test("resolves configured merge update columns case-insensitively", () => {
  assert.deepEqual(incrementalMergeUpdateColumns(["ID", "CustomerName", "updated_at"], { merge_update_columns: ["customername", "id"] }), [
    "CustomerName",
    "ID",
  ]);
});

test("excludes merge columns case-insensitively while preserving model order", () => {
  assert.deepEqual(incrementalMergeUpdateColumns(["ID", "CustomerName", "updated_at"], { mergeExcludeColumns: ["customername"] }), ["ID", "updated_at"]);
});

test("rejects conflicting, malformed, and unknown merge column settings", () => {
  assert.throws(
    () =>
      incrementalMergeUpdateColumns(["id"], {
        merge_update_columns: ["id"],
        merge_exclude_columns: ["id"],
      }),
    { code: "INVALID_INCREMENTAL_CONFIG" },
  );
  assert.throws(() => incrementalMergeUpdateColumns(["id"], { merge_update_columns: ["missing"] }), { code: "INVALID_INCREMENTAL_CONFIG" });
  assert.throws(() => incrementalMergeUpdateColumns(["id"], { merge_exclude_columns: [""] }), { code: "INVALID_INCREMENTAL_CONFIG" });
});

test("normalizes incremental predicates from string and list settings", () => {
  assert.deepEqual(resolveIncrementalPredicates({ incremental_predicates: "  source.updated_at > target.updated_at  " }), [
    "source.updated_at > target.updated_at",
  ]);
  assert.deepEqual(resolveIncrementalPredicates({ predicates: [" id > 0 ", " active = true "] }), ["id > 0", "active = true"]);
  assert.deepEqual(resolveIncrementalPredicates(), []);
});

test("rejects empty or non-string incremental predicates", () => {
  assert.throws(() => resolveIncrementalPredicates({ incrementalPredicates: ["id > 0", "  "] }), { code: "INVALID_INCREMENTAL_CONFIG" });
  assert.throws(() => resolveIncrementalPredicates({ predicates: { sql: "id > 0" } }), { code: "INVALID_INCREMENTAL_CONFIG" });
});
