import { DbtError } from "../core/errors.js";

export type SnapshotStrategy = "timestamp" | "check";
export type SnapshotHardDeletes = "ignore" | "invalidate" | "new_record";

export interface NormalizedSnapshotConfig {
  strategy: SnapshotStrategy;
  uniqueKey: string[];
  updatedAt: string;
  checkColumns: string[];
  hardDeletes: SnapshotHardDeletes;
  validFrom: string;
  validTo: string;
  scdId: string;
  updatedAtColumn: string;
  isDeleted: string;
  validToCurrent?: string;
}

export interface SnapshotSqlPlanOptions extends NormalizedSnapshotConfig {
  relation: string;
  stage: string;
  sourceColumns: string[];
  stringType: string;
  nullTimestamp: string;
  nullSafeKeyEquality?: boolean;
}

export interface SnapshotSqlPlan {
  createTable: string;
  closeChangedRows: string;
  insertSourceRows: string;
  closeDeletedRows?: string;
  insertDeletedRows?: string;
}

function mapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

export function normalizeSnapshotConfig(configValue: unknown, sourceColumns: string[], relationIdentifier: string): NormalizedSnapshotConfig {
  const config = mapping(configValue);
  const strategy = stringValue(config.strategy);
  const uniqueKey = stringList(config.uniqueKey ?? config.unique_key);
  const updatedAt = stringValue(config.updated_at ?? config.updatedAt) ?? "";
  if (uniqueKey.length === 0) throw new DbtError(`Snapshot ${relationIdentifier} requires a unique_key`, { code: "INVALID_SNAPSHOT_CONFIG" });
  if (strategy !== "timestamp" && strategy !== "check") {
    throw new DbtError(`Snapshot ${relationIdentifier} requires the timestamp or check strategy`, { code: "INVALID_SNAPSHOT_CONFIG" });
  }
  if (strategy === "timestamp" && !updatedAt) {
    throw new DbtError(`Timestamp snapshot ${relationIdentifier} requires updated_at`, { code: "INVALID_SNAPSHOT_CONFIG" });
  }

  const checkValue = config.check_cols ?? config.checkCols;
  const checkColumns = checkValue === "all" || checkValue === undefined ? sourceColumns : stringList(checkValue);
  if (strategy === "check" && checkColumns.length === 0) {
    throw new DbtError(`Check snapshot ${relationIdentifier} requires non-empty check_cols`, { code: "INVALID_SNAPSHOT_CONFIG" });
  }
  if (strategy === "timestamp" && !sourceColumns.includes(updatedAt)) {
    throw new DbtError(`Snapshot query does not return updated_at column ${JSON.stringify(updatedAt)}`, { code: "INVALID_SNAPSHOT_CONFIG" });
  }
  if (strategy === "check" && updatedAt && !sourceColumns.includes(updatedAt)) {
    throw new DbtError(`Snapshot query does not return updated_at column ${JSON.stringify(updatedAt)}`, { code: "INVALID_SNAPSHOT_CONFIG" });
  }
  if (uniqueKey.some((key) => !sourceColumns.includes(key))) {
    throw new DbtError("Snapshot query does not return all unique_key columns", { code: "INVALID_SNAPSHOT_CONFIG" });
  }
  if (checkColumns.some((column) => !sourceColumns.includes(column))) {
    throw new DbtError("Snapshot query does not return all check_cols", { code: "INVALID_SNAPSHOT_CONFIG" });
  }

  const names = mapping(config.snapshot_meta_column_names ?? config.snapshotMetaColumnNames);
  const validFrom = stringValue(names.dbt_valid_from) ?? "dbt_valid_from";
  const validTo = stringValue(names.dbt_valid_to) ?? "dbt_valid_to";
  const scdId = stringValue(names.dbt_scd_id) ?? "dbt_scd_id";
  const updatedAtColumn = stringValue(names.dbt_updated_at) ?? "dbt_updated_at";
  const isDeleted = stringValue(names.dbt_is_deleted) ?? "dbt_is_deleted";
  const metadataNames = [validFrom, validTo, scdId, updatedAtColumn, isDeleted];
  if (new Set(metadataNames).size !== metadataNames.length) {
    throw new DbtError("Snapshot metadata column names must be unique", { code: "INVALID_SNAPSHOT_CONFIG" });
  }
  if (new Set(sourceColumns).size !== sourceColumns.length || [...metadataNames, "__dbt_change_type"].some((name) => sourceColumns.includes(name))) {
    throw new DbtError("Snapshot query returns duplicate or reserved column names", { code: "INVALID_SNAPSHOT_CONFIG" });
  }

  const hardDeletesValue = stringValue(config.hard_deletes ?? config.hardDeletes) ?? "ignore";
  const hardDeletes = hardDeletesValue.toLowerCase();
  if (hardDeletes !== "ignore" && hardDeletes !== "invalidate" && hardDeletes !== "new_record") {
    throw new DbtError(`Snapshot ${relationIdentifier} hard_deletes must be ignore, invalidate, or new_record`, { code: "INVALID_SNAPSHOT_CONFIG" });
  }
  const validToCurrent = stringValue(config.dbt_valid_to_current);

  return {
    strategy,
    uniqueKey,
    updatedAt,
    checkColumns,
    hardDeletes,
    validFrom,
    validTo,
    scdId,
    updatedAtColumn,
    isDeleted,
    ...(validToCurrent ? { validToCurrent } : {}),
  };
}

export function buildSnapshotSqlPlan(options: SnapshotSqlPlanOptions): SnapshotSqlPlan {
  const q = quoteIdentifier;
  const source = "snapshot_source";
  const target = "snapshot_target";
  const timestamp = (alias: string): string =>
    options.updatedAt ? `COALESCE(CAST(${alias}.${q(options.updatedAt)} AS TIMESTAMP), CURRENT_TIMESTAMP)` : "CURRENT_TIMESTAMP";
  const hash = (alias: string, timestampExpression: string): string => {
    const values = [...options.uniqueKey.map((key) => `${alias}.${q(key)}`), timestampExpression];
    const parts = values.flatMap((value, index) => {
      const cast = `COALESCE(CAST(${value} AS ${options.stringType}), '')`;
      return index === 0 ? [cast] : ["'|'", cast];
    });
    return `MD5(CONCAT(${parts.join(", ")}))`;
  };
  const active =
    options.validToCurrent === undefined
      ? `${target}.${q(options.validTo)} IS NULL`
      : `(${target}.${q(options.validTo)} = ${options.validToCurrent} OR ${target}.${q(options.validTo)} IS NULL)`;
  const keyMatch = options.uniqueKey
    .map((key) =>
      options.nullSafeKeyEquality === true ? `${target}.${q(key)} IS NOT DISTINCT FROM ${source}.${q(key)}` : `${target}.${q(key)} = ${source}.${q(key)}`,
    )
    .join(" AND ");
  const changed =
    options.strategy === "timestamp"
      ? `${timestamp(source)} > ${target}.${q(options.updatedAtColumn)}`
      : options.checkColumns.map((column) => `${target}.${q(column)} IS DISTINCT FROM ${source}.${q(column)}`).join(" OR ");
  const sourceTimestamp = timestamp(source);
  const metadata = [
    `${hash(source, sourceTimestamp)} AS ${q(options.scdId)}`,
    `${sourceTimestamp} AS ${q(options.updatedAtColumn)}`,
    `${sourceTimestamp} AS ${q(options.validFrom)}`,
    `${options.validToCurrent ?? options.nullTimestamp} AS ${q(options.validTo)}`,
    ...(options.hardDeletes === "new_record" ? [`FALSE AS ${q(options.isDeleted)}`] : []),
  ];
  const insertColumns = [
    ...options.sourceColumns,
    options.scdId,
    options.updatedAtColumn,
    options.validFrom,
    options.validTo,
    ...(options.hardDeletes === "new_record" ? [options.isDeleted] : []),
  ];
  const closeChangedRows = `UPDATE ${options.relation} AS ${target} SET ${q(options.validTo)} = ${sourceTimestamp} FROM ${options.stage} AS ${source} WHERE ${active} AND ${keyMatch} AND (${changed}${options.hardDeletes === "new_record" ? ` OR COALESCE(${target}.${q(options.isDeleted)}, FALSE) = TRUE` : ""})`;
  const insertSourceRows = `INSERT INTO ${options.relation} (${insertColumns.map(q).join(", ")}) SELECT ${[
    ...options.sourceColumns.map((column) => `${source}.${q(column)}`),
    ...metadata,
  ].join(
    ", ",
  )} FROM ${options.stage} AS ${source} LEFT JOIN ${options.relation} AS ${target} ON ${active} AND ${keyMatch} WHERE ${target}.${q(options.scdId)} IS NULL OR (${changed})${options.hardDeletes === "new_record" ? ` OR COALESCE(${target}.${q(options.isDeleted)}, FALSE) = TRUE` : ""}`;
  const plan: SnapshotSqlPlan = {
    createTable: `CREATE TABLE ${options.relation} AS SELECT ${source}.*, ${metadata.join(", ")} FROM ${options.stage} AS ${source}`,
    closeChangedRows,
    insertSourceRows,
  };
  if (options.hardDeletes !== "ignore") {
    const missingFromSource = `NOT EXISTS (SELECT 1 FROM ${options.stage} AS ${source} WHERE ${options.uniqueKey
      .map((key) =>
        options.nullSafeKeyEquality === true ? `${target}.${q(key)} IS NOT DISTINCT FROM ${source}.${q(key)}` : `${target}.${q(key)} = ${source}.${q(key)}`,
      )
      .join(" AND ")})`;
    const notDeleted = options.hardDeletes === "new_record" ? ` AND COALESCE(${target}.${q(options.isDeleted)}, FALSE) = FALSE` : "";
    plan.closeDeletedRows = `UPDATE ${options.relation} AS ${target} SET ${q(options.validTo)} = CURRENT_TIMESTAMP WHERE ${active} AND ${missingFromSource}${notDeleted}`;
    if (options.hardDeletes === "new_record") {
      const deleteTimestamp = "CURRENT_TIMESTAMP";
      const deletedMetadata = [
        `${hash(target, deleteTimestamp)} AS ${q(options.scdId)}`,
        `${deleteTimestamp} AS ${q(options.updatedAtColumn)}`,
        `${deleteTimestamp} AS ${q(options.validFrom)}`,
        `${options.validToCurrent ?? options.nullTimestamp} AS ${q(options.validTo)}`,
        `TRUE AS ${q(options.isDeleted)}`,
      ];
      plan.insertDeletedRows = `INSERT INTO ${options.relation} (${insertColumns.map(q).join(", ")}) SELECT ${[
        ...options.sourceColumns.map((column) => `${target}.${q(column)}`),
        ...deletedMetadata,
      ].join(
        ", ",
      )} FROM ${options.relation} AS ${target} WHERE ${active} AND ${missingFromSource} AND COALESCE(${target}.${q(options.isDeleted)}, FALSE) = FALSE`;
    }
  }
  return plan;
}
