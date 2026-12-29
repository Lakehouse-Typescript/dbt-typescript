import { col, type Columns, type DataFrame, type Expr, lit, type Row, Schema, type SessionContext } from "datafusion-typescript";
import { typeToString } from "datafusion-typescript/arrow";
import { DbtError } from "../../core/errors.js";
import type { DbtAdapter, DbtAdapterColumn } from "../../core/types.js";
import { planIncrementalSchema, resolveIncrementalPredicates } from "../incremental-config.js";

export type Model = Parameters<DbtAdapter["createModel"]>[0];
export type Seed = Parameters<DbtAdapter["loadSeed"]>[0];

export function columns(frame: DataFrame): DbtAdapterColumn[] {
  return frame.schema.fields.map((field) => ({ name: field.name, type: typeToString(field.type) }));
}

export function validateColumns(frame: DataFrame) {
  if (new Set(frame.columns).size !== frame.columns.length) {
    throw new DbtError("DataFusion models require unique column names", { code: "INVALID_MODEL_CONFIG" });
  }
}

export async function readSeed(session: SessionContext, options: Seed): Promise<DataFrame> {
  const config = options.config ?? {};
  const csv = {
    header: config.header !== false,
    delimiter: typeof config.delimiter === "string" ? config.delimiter : ",",
    quote: typeof config.quote === "string" ? config.quote : '"',
    escape: typeof config.escape === "string" ? config.escape : undefined,
    newlinesInValues: true,
  };
  let frame = await session.readCsv(options.filePath, csv);
  const types = config.columnTypes ?? config.column_types;
  if (types && typeof types === "object") {
    const fields = [...frame.schema.fields];
    for (const [name, type] of Object.entries(types)) {
      const i = fields.findIndex((field) => field.name === name);
      if (i < 0 || typeof type !== "string") throw new DbtError(`Invalid seed column type for ${name}`, { code: "INVALID_SEED_CSV" });
      const cast = await session.sql(`SELECT CAST(NULL AS ${type}) AS value`);
      fields[i] = fields[i]!.withType(cast.schema.fields[0]!.type);
    }
    // Apply overrides at the reader so text identifiers keep their leading zeros.
    frame = await session.readCsv(options.filePath, { ...csv, schema: new Schema(fields) });
  }
  return options.empty ? frame.limit(0) : frame;
}

export function incrementalKeys(options: Model, frame: DataFrame): string[] {
  const strategy = options.incrementalStrategy ?? "append";
  const config = options.modelConfig ?? {};
  if (
    options.microbatch ||
    !["append", "delete+insert", "merge"].includes(strategy) ||
    resolveIncrementalPredicates(config).length ||
    config.mergeUpdateColumns ||
    config.merge_update_columns ||
    config.mergeExcludeColumns ||
    config.merge_exclude_columns
  ) {
    throw new DbtError("DataFusion supports append and full-row keyed replacement", { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
  }
  if (strategy === "append") return [];
  const keys = typeof options.uniqueKey === "string" ? [options.uniqueKey] : options.uniqueKey;
  if (!keys?.length || keys.some((key) => typeof key !== "string" || !key.trim())) {
    throw new DbtError(`DataFusion ${strategy} requires a unique_key`, { code: "INVALID_INCREMENTAL_CONFIG" });
  }
  if (keys.some((key) => !frame.schema.field(key)) || new Set(keys).size !== keys.length) {
    throw new DbtError("Choose distinct unique_key columns from the DataFusion model", { code: "INVALID_INCREMENTAL_CONFIG" });
  }
  return keys;
}

export async function incremental(target: DataFrame, incoming: DataFrame, keys: string[], options: Model): Promise<DataFrame> {
  const plan = planIncrementalSchema({
    identifier: options.relation.identifier,
    source: columns(incoming),
    target: columns(target),
    keys,
    ...(options.onSchemaChange ? { onSchemaChange: options.onSchemaChange } : {}),
  });
  for (const key of keys) {
    if (typeToString(target.schema.field(key)!.type) !== typeToString(incoming.schema.field(key)!.type)) {
      throw new DbtError(`Incremental key ${key} must have the same type in the input and target`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
    }
  }
  const output = options.onSchemaChange === "append_new_columns" ? [...columns(target), ...plan.add] : plan.columns;
  const fields = output.map(({ name }) => {
    const source = incoming.schema.field(name);
    return options.onSchemaChange === "sync_all_columns" ? source! : (target.schema.field(name) ?? source!);
  });
  const align = (frame: DataFrame) => {
    const projected = fields.map(({ name, type }) => (frame.schema.field(name) ? col(name).cast(type) : lit(null, type)).as(name));
    return frame.select(projected as [Expr, ...Expr[]]);
  };
  const existing = align(target);
  let updates = align(incoming);
  if (!keys.length) return existing.union(updates);
  const match = (left: Columns<Row>, right: Columns<Row>) =>
    keys.map((key) => (options.nullSafeKeyEquality ? left[key]!.isNotDistinctFrom(right[key]!) : left[key]!.eq(right[key]!))).reduce((a, b) => a.and(b));
  updates = await keyedUpdates(updates, keys, options);
  const retained = existing.join(updates, { how: "anti", on: match });
  if (options.incrementalStrategy === "merge" && options.onSchemaChange === "append_new_columns") {
    // A partial update changes the supplied columns. Existing values survive
    // on matched rows, while unmatched rows receive null for missing columns.
    const omitted = existing.columns.filter((name) => !incoming.schema.field(name));
    if (omitted.length) {
      let suffix = "_target";
      while (keys.some((key) => existing.schema.field(key + suffix))) suffix += "_";
      updates = updates
        .select(updates.columns.filter((name) => !omitted.includes(name)))
        .join(existing.select([...keys, ...omitted]), { how: "left", on: match, suffix })
        .select(existing.columns);
    }
  }
  return retained.union(updates);
}

export async function keyedUpdates(frame: DataFrame, keys: string[], options: Model) {
  // Evaluate the incoming query once even when it reads the current model.
  const updates = await frame.cache();
  if (options.incrementalStrategy === "merge") {
    const keyRows = updates.select(keys);
    const comparable = options.nullSafeKeyEquality
      ? keyRows
      : keyRows.filter(keys.map<Expr<boolean | null>>((key) => col(key).isNotNull()).reduce((a, b) => a.and(b)));
    if ((await comparable.distinct().count()) !== (await comparable.count())) {
      throw new DbtError("DataFusion merge requires one source row per unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
  }
  return updates;
}
