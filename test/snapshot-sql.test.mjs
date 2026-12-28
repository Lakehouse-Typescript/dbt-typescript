import assert from "node:assert/strict";
import test from "node:test";
import { buildSnapshotSqlPlan, normalizeSnapshotConfig } from "../dist/adapter/snapshot-sql.js";

const columns = ["id", "tenant", "status", "updated_at"];

test("normalizes snapshot aliases, metadata names, and delete modes", () => {
  const config = normalizeSnapshotConfig(
    {
      strategy: "check",
      uniqueKey: ["id", "tenant"],
      updatedAt: "updated_at",
      checkCols: ["status"],
      hardDeletes: "NEW_RECORD",
      snapshotMetaColumnNames: { dbt_valid_from: "valid_from", dbt_valid_to: "valid_to", dbt_scd_id: "scd" },
      dbt_valid_to_current: "TIMESTAMP '9999-01-01'",
    },
    columns,
    "orders",
  );
  assert.deepEqual(config, {
    strategy: "check",
    uniqueKey: ["id", "tenant"],
    updatedAt: "updated_at",
    checkColumns: ["status"],
    hardDeletes: "new_record",
    validFrom: "valid_from",
    validTo: "valid_to",
    scdId: "scd",
    updatedAtColumn: "dbt_updated_at",
    isDeleted: "dbt_is_deleted",
    validToCurrent: "TIMESTAMP '9999-01-01'",
  });
  const plan = buildSnapshotSqlPlan({
    ...config,
    relation: "target",
    stage: "stage",
    sourceColumns: columns,
    stringType: "VARCHAR",
    nullSafeKeyEquality: true,
  });
  assert.match(plan.createTable, /FALSE AS "dbt_is_deleted"/);
  assert.match(plan.closeChangedRows, /IS NOT DISTINCT FROM/);
  assert.match(plan.closeChangedRows, /IS DISTINCT FROM/);
  assert.match(plan.closeChangedRows, /COALESCE\(snapshot_target\."dbt_is_deleted", FALSE\) = TRUE/);
  assert.match(plan.insertSourceRows, /MAX\(CAST\(snapshot_target\."valid_to" AS TIMESTAMPTZ\)\) AS "valid_to"/);
  assert.match(plan.insertSourceRows, /WHERE snapshot_target\."scd" IS NOT TRUE/);
  assert.match(plan.closeDeletedRows, /NOT EXISTS/);
  assert.match(plan.insertDeletedRows, /TRUE AS "dbt_is_deleted"/);
});

test("validates snapshot configuration and source columns", () => {
  const cases = [
    [null, columns],
    [{ unique_key: "id", strategy: "other" }, columns],
    [{ unique_key: "id", strategy: "timestamp" }, columns],
    [{ unique_key: "id", strategy: "timestamp", updated_at: "absent" }, columns],
    [{ unique_key: "id", strategy: "check", updated_at: "absent" }, columns],
    [{ unique_key: "absent", strategy: "check" }, columns],
    [{ unique_key: "id", strategy: "check", check_cols: [] }, columns],
    [{ unique_key: "id", strategy: "check", check_cols: ["absent"] }, columns],
    [{ unique_key: "id", strategy: "check", snapshot_meta_column_names: { dbt_valid_from: "dbt_valid_to" } }, columns],
    [{ unique_key: "id", strategy: "check" }, [...columns, "id"]],
    [{ unique_key: "id", strategy: "check" }, [...columns, "__dbt_change_type"]],
    [{ unique_key: "id", strategy: "check", hard_deletes: "unknown" }, columns],
  ];
  for (const [config, sourceColumns] of cases) {
    assert.throws(() => normalizeSnapshotConfig(config, sourceColumns, "orders"), { code: "INVALID_SNAPSHOT_CONFIG" });
  }
});

test("renders timestamp snapshots and hard delete invalidation", () => {
  const config = normalizeSnapshotConfig({ strategy: "timestamp", unique_key: "id", updated_at: "updated_at", hard_deletes: "invalidate" }, columns, "orders");
  const plan = buildSnapshotSqlPlan({
    ...config,
    relation: "target",
    stage: "stage",
    sourceColumns: columns,
    stringType: "TEXT",
  });
  assert.match(plan.closeChangedRows, /COALESCE\(CAST\(snapshot_source\."updated_at" AS TIMESTAMPTZ\), CURRENT_TIMESTAMP\) >/);
  assert.match(plan.closeDeletedRows, /NOT EXISTS/);
  assert.equal(plan.insertDeletedRows, undefined);
  const check = normalizeSnapshotConfig({ strategy: "check", unique_key: "id", check_cols: "all" }, columns, "orders");
  const ignored = buildSnapshotSqlPlan({ ...check, relation: "target", stage: "stage", sourceColumns: columns, stringType: "TEXT" });
  assert.match(ignored.createTable, /CURRENT_TIMESTAMP/);
  assert.equal(ignored.closeDeletedRows, undefined);
});
