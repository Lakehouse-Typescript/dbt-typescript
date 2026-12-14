import { DbtError } from "../core/errors.js";
import type { ModelConfig } from "../core/types.js";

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

export function incrementalMergeUpdateColumns(columns: string[], config?: ModelConfig): string[] {
  const updateColumns = columnList(configuredColumns(config, "mergeUpdateColumns", "merge_update_columns"), "merge_update_columns");
  const excludeColumns = columnList(configuredColumns(config, "mergeExcludeColumns", "merge_exclude_columns"), "merge_exclude_columns");
  if (updateColumns?.length && excludeColumns?.length) {
    throw new DbtError("Set only one of merge_update_columns and merge_exclude_columns", { code: "INVALID_INCREMENTAL_CONFIG" });
  }

  const columnNames = new Map(columns.map((column) => [column.toLowerCase(), column]));
  if (updateColumns?.length) {
    return updateColumns.map((column) => {
      const resolved = columnNames.get(column.toLowerCase());
      if (!resolved) {
        throw new DbtError(`merge_update_columns references column ${JSON.stringify(column)} that is not present in the incremental model`, {
          code: "INVALID_INCREMENTAL_CONFIG",
        });
      }
      return resolved;
    });
  }
  if (excludeColumns?.length) {
    const excluded = new Set(excludeColumns.map((column) => column.toLowerCase()));
    return columns.filter((column) => !excluded.has(column.toLowerCase()));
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
