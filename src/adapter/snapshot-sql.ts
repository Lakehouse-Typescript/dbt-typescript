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
  observedAt?: string;
  autocommit?: boolean;
  nullSafeKeyEquality?: boolean;
  compareNativeTimestamps?: boolean;
  targetHasDeletionFlag?: boolean;
}

export interface SnapshotSqlPlan {
  checkSource: string;
  checkOpenEnd?: string;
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

/** Run before any DDL or row changes, including on autocommit catalogs. */
export async function validateSnapshotInputs(
  plan: SnapshotSqlPlan,
  identifier: string,
  exists: boolean,
  firstValue: (sql: string) => Promise<unknown>,
): Promise<void> {
  const problem = await firstValue(plan.checkSource);
  if (problem === "duplicate") {
    throw new DbtError(`Snapshot ${identifier} has duplicate unique_key values. Return one source row per key.`, { code: "INVALID_SNAPSHOT_CONFIG" });
  }
  if (problem === "null") {
    throw new DbtError(`Snapshot ${identifier} has a null unique_key. Supply a non-null key or enable flags.enable_truthy_nulls_equals_macro.`, {
      code: "INVALID_SNAPSHOT_CONFIG",
    });
  }
  if (problem === "boundary" || (exists && plan.checkOpenEnd && (await firstValue(plan.checkOpenEnd)))) {
    throw new DbtError(
      `Snapshot ${identifier} needs a consistent dbt_valid_to_current later than its validity boundaries. Restore the marker with an explicit offset or migrate current rows to NULL.`,
      { code: "INVALID_SNAPSHOT_TARGET" },
    );
  }
}

// Preserve the familiar key|timestamp input for ordinary keys. Where the separator
// or an empty field would be ambiguous, append the length of each key component.
// N distinguishes NULL from zero characters. A timestamp never ends in a pipe,
// so new framed inputs also stay distinct from previously stored plain inputs.
export function snapshotIdInput(keys: string[], timestamp: string, stringType: string, usePipes = false): string {
  const cast = (value: string) => `CAST(${value} AS ${stringType})`;
  const concat = (parts: string[]) => (usePipes ? `(${parts.join(" || ")})` : `CONCAT(${parts.join(", ")})`);
  const fields = keys.map(cast);
  const needsLengths = fields.map((field) => `(${field} IS NULL OR ${field} = '' OR ${field} LIKE '%|%')`).join(" OR ");
  const lengths = fields.flatMap((field) => [`COALESCE(${cast(`LENGTH(${field})`)}, 'N')`, "'|'"]);
  const suffix = `CASE WHEN ${needsLengths} THEN ${concat(["'|'", ...lengths])} ELSE '' END`;
  return concat([...fields.flatMap((field) => [`COALESCE(${field}, '')`, "'|'"]), `COALESCE(${cast(timestamp)}, '')`, suffix]);
}

export function buildSnapshotSqlPlan(options: SnapshotSqlPlanOptions): SnapshotSqlPlan {
  const q = quoteIdentifier;
  const source = "snapshot_source";
  const target = "snapshot_target";
  const now = options.observedAt ?? "CURRENT_TIMESTAMP";
  const rawTimestamp = `${source}.${q(options.updatedAt)}`;
  const sourceTimestamp = options.updatedAt ? `COALESCE(CAST(${rawTimestamp} AS TIMESTAMPTZ), ${now})` : now;
  const hash = (alias: string, timestampExpression: string): string => {
    const keys = options.uniqueKey.map((key) => `${alias}.${q(key)}`);
    return `MD5(${snapshotIdInput(keys, timestampExpression, options.stringType)})`;
  };
  const start = `${target}.${q(options.validFrom)}`;
  const end = `${target}.${q(options.validTo)}`;
  const endTime = `CAST(${end} AS TIMESTAMPTZ)`;
  const openEnd = `CAST(${options.validToCurrent ?? "NULL"} AS TIMESTAMPTZ)`;
  const active = options.validToCurrent === undefined ? `${end} IS NULL` : `(${endTime} = ${openEnd} OR ${end} IS NULL)`;
  const keyMatch = options.uniqueKey
    .map((key) =>
      options.nullSafeKeyEquality === true ? `${target}.${q(key)} IS NOT DISTINCT FROM ${source}.${q(key)}` : `${target}.${q(key)} = ${source}.${q(key)}`,
    )
    .join(" AND ");
  // Native nanosecond clocks can distinguish updates that share a TIMESTAMPTZ.
  // Keep the validity columns on the existing, independently advancing clock.
  const storedTimestamp = `${target}.${q(options.updatedAt)}`;
  const newer = options.compareNativeTimestamps ? `${rawTimestamp} > ${storedTimestamp}` : `${sourceTimestamp} > CAST(${storedTimestamp} AS TIMESTAMPTZ)`;
  const changed =
    options.strategy === "timestamp"
      ? `${rawTimestamp} IS NOT NULL AND (${storedTimestamp} IS NULL OR ${newer})`
      : options.checkColumns.map((column) => `${target}.${q(column)} IS DISTINCT FROM ${source}.${q(column)}`).join(" OR ");
  const restored = options.hardDeletes === "new_record" ? ` OR COALESCE(${target}.${q(options.isDeleted)}, FALSE) = TRUE` : "";
  // A restored key can carry a source clock older than its deletion. Advance validity
  // independently so the source clock still detects the next incremental update.
  const observation = `GREATEST(${now}, ${start} + INTERVAL '1 microsecond')`;
  const boundary = `CASE WHEN ${sourceTimestamp} <= ${start} THEN ${observation} ELSE ${sourceTimestamp} END`;
  const metadata = (validFrom: string) => [
    `${hash(source, validFrom)} AS ${q(options.scdId)}`,
    `${sourceTimestamp} AS ${q(options.updatedAtColumn)}`,
    `${validFrom} AS ${q(options.validFrom)}`,
    `${openEnd} AS ${q(options.validTo)}`,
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
  const closeChangedRows = `UPDATE ${options.relation} AS ${target} SET ${q(options.validTo)} = ${boundary} FROM ${options.stage} AS ${source} WHERE ${active} AND ${keyMatch} AND (${changed}${restored})`;
  // Read the boundary written by the update, even if the adapter runs each statement
  // in its own transaction. Only keys without a current version are inserted.
  const keys = options.uniqueKey.map(q).join(", ");
  // Use a reserved metadata name so the flag cannot shadow a user key.
  const hasCurrent = q(options.scdId);
  const history = `SELECT ${keys}, BOOL_OR(${active}) AS ${hasCurrent}, MAX(${endTime}) AS ${q(options.validTo)} FROM ${options.relation} AS ${target} GROUP BY ${keys}`;
  const validFrom =
    options.hardDeletes === "invalidate"
      ? `CASE WHEN ${sourceTimestamp} < ${end} THEN GREATEST(${end}, ${now}) ELSE ${sourceTimestamp} END`
      : `GREATEST(${sourceTimestamp}, ${end})`;
  const insertSourceRows = `INSERT INTO ${options.relation} (${insertColumns.map(q).join(", ")}) SELECT ${[
    ...options.sourceColumns.map((column) => `${source}.${q(column)}`),
    ...metadata(validFrom),
  ].join(", ")} FROM ${options.stage} AS ${source} LEFT JOIN (${history}) AS ${target} ON ${keyMatch} WHERE ${target}.${hasCurrent} IS NOT TRUE`;
  const checks = ["WHEN COUNT(*) > 1 THEN 'duplicate'"];
  if (!options.nullSafeKeyEquality) {
    const missing = options.uniqueKey.map((key) => `${source}.${q(key)} IS NULL`).join(" OR ");
    checks.push(`WHEN ${missing} THEN 'null'`);
  }
  if (options.validToCurrent !== undefined) {
    checks.push(`WHEN MAX(${sourceTimestamp}) >= ${openEnd} THEN 'boundary'`);
  }
  const plan: SnapshotSqlPlan = {
    checkSource: `SELECT problem FROM (SELECT CASE ${checks.join(" ")} END AS problem FROM ${options.stage} AS ${source} GROUP BY ${keys}) AS source_checks WHERE problem IS NOT NULL LIMIT 1`,
    createTable: `CREATE TABLE ${options.relation} AS SELECT ${source}.*, ${metadata(sourceTimestamp).join(", ")} FROM ${options.stage} AS ${source}`,
    closeChangedRows,
    insertSourceRows,
  };
  // An autocommit close can survive a failed insert. Resume only when the same
  // source key still supplies that exact boundary on retry.
  const excludePendingInsert =
    options.autocommit && options.updatedAt
      ? ` AND NOT EXISTS (SELECT 1 FROM ${options.stage} AS ${source} WHERE ${keyMatch} AND ${sourceTimestamp} = MAX(${endTime}))`
      : "";
  const sourceForKey = `SELECT 1 FROM ${options.stage} AS ${source} WHERE ${keyMatch}`;
  const missingFromSource = `NOT EXISTS (${sourceForKey})`;
  const deleted = `COALESCE(${target}.${q(options.isDeleted)}, FALSE)`;
  let needsRoom = `${active} AND ${observation} >= ${openEnd}`;
  // A future-dated deletion can close the last version one microsecond after its start.
  let unmatchedEnd = `BOOL_OR(${active}) IS NOT TRUE AND MAX(${endTime}) > GREATEST(${now}, MAX(${start}) + INTERVAL '1 microsecond')${excludePendingInsert}`;
  if (options.compareNativeTimestamps) {
    // Several distinct events can use all the available microseconds. A replay
    // needs no further boundary. A deletion or restoration still needs one.
    let unchanged = options.hardDeletes === "ignore" ? `NOT EXISTS (${sourceForKey} AND (${changed}))` : `EXISTS (${sourceForKey} AND NOT (${changed}))`;
    if (options.hardDeletes === "new_record" && options.targetHasDeletionFlag) {
      unchanged = `CASE WHEN ${deleted} THEN ${missingFromSource} ELSE ${unchanged} END`;
    }
    needsRoom += ` AND NOT (${unchanged})`;
    // Only invalidation can leave a completed key with no active row. A replay
    // of a closed key at a future boundary indicates a shifted open marker.
    if (options.hardDeletes !== "invalidate") {
      unmatchedEnd += ` OR (BOOL_OR(${active}) IS NOT TRUE AND MAX(${endTime}) > ${now} AND ARG_MAX(${unchanged}, ${start}))`;
    }
  }
  if (options.validToCurrent !== undefined) {
    plan.checkOpenEnd = `SELECT 1 AS problem FROM ${options.relation} AS ${target}
      WHERE ${end} IS NULL OR ${endTime} > ${now} OR ${endTime} >= ${openEnd}
      GROUP BY ${keys}
      HAVING MAX(${endTime}) > ${openEnd}
          OR BOOL_OR(${needsRoom})
          OR (${unmatchedEnd})
      LIMIT 1`;
  } else {
    // A future close has a future successor unless the key was invalidated.
    // Group just those intervals so ordinary open rows stay out of the aggregate.
    plan.checkOpenEnd = `SELECT 1 AS problem FROM ${options.relation} AS ${target}
      WHERE ${endTime} > ${now} OR ${start} > ${now}
      GROUP BY ${keys}
      HAVING ${unmatchedEnd}
      LIMIT 1`;
  }
  if (options.hardDeletes !== "ignore") {
    const notDeleted = options.hardDeletes === "new_record" ? ` AND ${deleted} = FALSE` : "";
    plan.closeDeletedRows = `UPDATE ${options.relation} AS ${target} SET ${q(options.validTo)} = ${observation} WHERE ${active} AND ${missingFromSource}${notDeleted}`;
    if (options.hardDeletes === "new_record") {
      const deleteTimestamp = observation;
      const deletedMetadata = [
        `${hash(target, deleteTimestamp)} AS ${q(options.scdId)}`,
        `${deleteTimestamp} AS ${q(options.updatedAtColumn)}`,
        `${deleteTimestamp} AS ${q(options.validFrom)}`,
        `${openEnd} AS ${q(options.validTo)}`,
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
