import { DbtError } from "../core/errors.js";
import type { DbtAdapterColumn, ModelConfig } from "../core/types.js";

function configuredColumns(config: ModelConfig | undefined, camelCase: string, snakeCase: string): unknown {
  if (!config) return undefined;
  if (Object.hasOwn(config, camelCase)) return config[camelCase];
  return config[snakeCase];
}

function columnList(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((column) => typeof column !== "string" || column.trim().length === 0)) {
    throw new DbtError(`${name} must be a list of non-empty column names`, { code: "INVALID_INCREMENTAL_CONFIG" });
  }
  return value as string[];
}

export function incrementalMergeUpdateColumns(columns: string[], config?: ModelConfig, columnKey = (name: string) => name.toLowerCase()): string[] {
  const updateColumns = columnList(configuredColumns(config, "mergeUpdateColumns", "merge_update_columns"), "merge_update_columns");
  const excludeColumns = columnList(configuredColumns(config, "mergeExcludeColumns", "merge_exclude_columns"), "merge_exclude_columns");
  if (updateColumns?.length && excludeColumns?.length) {
    throw new DbtError("Set only one of merge_update_columns and merge_exclude_columns", { code: "INVALID_INCREMENTAL_CONFIG" });
  }

  const columnNames = new Map(columns.map((column) => [columnKey(column), column]));
  if (updateColumns?.length) {
    return updateColumns.map((column) => {
      const resolved = columnNames.get(columnKey(column));
      if (!resolved) {
        throw new DbtError(`merge_update_columns references column ${JSON.stringify(column)} that is not present in the incremental model`, {
          code: "INVALID_INCREMENTAL_CONFIG",
        });
      }
      return resolved;
    });
  }
  if (excludeColumns?.length) {
    const excluded = new Set(excludeColumns.map(columnKey));
    return columns.filter((column) => !excluded.has(columnKey(column)));
  }
  return [...columns];
}

export function resolveIncrementalPredicates(config?: ModelConfig): string[] {
  const values = config as Record<string, unknown> | undefined;
  const configured = values?.predicates ?? values?.incrementalPredicates ?? values?.incremental_predicates;
  if (configured === undefined || configured === null) return [];
  const predicates = typeof configured === "string" ? [configured] : Array.isArray(configured) ? configured : undefined;
  if (!predicates || predicates.some((predicate) => typeof predicate !== "string" || predicate.trim().length === 0)) {
    throw new DbtError("incremental_predicates must be a string or a list of non-empty SQL expressions", { code: "INVALID_INCREMENTAL_CONFIG" });
  }
  return predicates.map((predicate) => (predicate as string).trim());
}

/** DuckDB folds ASCII identifier case, including for quoted column names. */
export function duckDbColumnKey(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function planIncrementalSchema(options: {
  identifier: string;
  source: DbtAdapterColumn[];
  target: DbtAdapterColumn[];
  onSchemaChange?: string;
  contractEnforced?: boolean;
  keys?: string[];
  custom?: boolean;
  columnKey?: (name: string) => string;
}) {
  const { source, target, identifier, columnKey = (name: string) => name } = options;
  const mode = options.onSchemaChange ?? (options.contractEnforced ? "fail" : "ignore");
  if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(mode)) {
    throw new DbtError(`Incremental schema change mode ${JSON.stringify(mode)} is not supported`, { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
  }

  const sourceByName = new Map(source.map((column) => [columnKey(column.name), column]));
  const targetNames = new Set(target.map((column) => columnKey(column.name)));
  const added = source.filter((column) => !targetNames.has(columnKey(column.name)));
  const removed = target.filter((column) => !sourceByName.has(columnKey(column.name)));
  const changed: DbtAdapterColumn[] = [];
  const columns: DbtAdapterColumn[] = [];
  for (const column of target) {
    const incoming = sourceByName.get(columnKey(column.name));
    if (!incoming) continue;
    if (incoming.type !== column.type) changed.push({ name: column.name, type: incoming.type });
    columns.push(mode === "sync_all_columns" ? { name: column.name, type: incoming.type } : column);
  }
  if (mode === "append_new_columns" || mode === "sync_all_columns") columns.push(...added);

  if (options.contractEnforced && removed.length) {
    throw new DbtError(`Incremental model ${identifier} has columns outside its enforced contract`, { code: "MODEL_CONTRACT_MISMATCH" });
  }
  if (columns.length === 0) {
    throw new DbtError(`Incremental model ${identifier} has no shared columns with its existing table`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
  }
  for (const key of options.keys ?? []) {
    if (!sourceByName.has(columnKey(key)) || !targetNames.has(columnKey(key))) {
      throw new DbtError(`Incremental model ${identifier} requires key ${JSON.stringify(key)} in both query and target`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
  }
  if ((mode === "fail" && (added.length || removed.length || changed.length)) || (mode === "ignore" && !options.custom && removed.length)) {
    const names = (columns: DbtAdapterColumn[]) => columns.map(({ name }) => JSON.stringify(name)).join(", ");
    const differences = [
      removed.length ? `missing from query ${names(removed)}` : "",
      mode === "fail" && added.length ? `new in query ${names(added)}` : "",
      mode === "fail" && changed.length ? `type changed for ${names(changed)}` : "",
    ].filter(Boolean);
    throw new DbtError(`Incremental model ${identifier} violates on_schema_change=${mode} (${differences.join(", ")})`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
  }
  return {
    columns,
    add: mode === "append_new_columns" || mode === "sync_all_columns" ? added : [],
    alter: mode === "sync_all_columns" ? changed : [],
    drop: mode === "sync_all_columns" ? removed : [],
  };
}
