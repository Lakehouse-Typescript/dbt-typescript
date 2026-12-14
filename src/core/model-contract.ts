import { DbtError } from "./errors.js";
import { emitDbtWarning } from "./warnings.js";
import type { ColumnProperty, DbtAdapter, DbtConstraint, DbtModelConstraintSupport, DbtModelContract, DbtNode, ModelConfig, RelationParts } from "./types.js";

function contractConfig(config: ModelConfig): Record<string, unknown> {
  const value = config.contract;
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function hasEnforcedModelContract(config: ModelConfig): boolean {
  return contractConfig(config).enforced === true;
}

export function validateModelContractConfiguration(node: DbtNode, materialized: string, adapterType?: string): void {
  const constraints = [...(node.constraints ?? []), ...node.columns.flatMap((column) => column.constraints ?? [])];
  const clickhouseColumnOptions = adapterType === "clickhouse" ? node.columns.filter((column) => column.codec !== undefined || column.ttl !== undefined) : [];
  if (!hasEnforcedModelContract(node.config)) {
    if (constraints.length > 0 || clickhouseColumnOptions.length > 0) {
      throw new DbtError(`Model ${node.name} must enforce a contract to use constraints, codec, or ttl`, { code: "INVALID_MODEL_CONTRACT" });
    }
    return;
  }
  for (const column of clickhouseColumnOptions) {
    if (column.codec !== undefined && !column.codec.trim())
      throw new DbtError(`Model ${node.name} column ${JSON.stringify(column.name)} codec must be a non-empty expression`, { code: "INVALID_MODEL_CONTRACT" });
    if (column.ttl !== undefined && !column.ttl.trim())
      throw new DbtError(`Model ${node.name} column ${JSON.stringify(column.name)} ttl must be a non-empty expression`, { code: "INVALID_MODEL_CONTRACT" });
  }
  const normalizedMaterialization = materialized.toLowerCase();
  const clickhouseMaterializedView = normalizedMaterialization === "materialized_view" && adapterType === "clickhouse";
  const databricksStreamingTable = normalizedMaterialization === "streaming_table" && adapterType === "databricks";
  const databricksMaterializedView = normalizedMaterialization === "materialized_view" && adapterType === "databricks";
  if (
    !clickhouseMaterializedView &&
    !databricksStreamingTable &&
    !databricksMaterializedView &&
    normalizedMaterialization !== "table" &&
    normalizedMaterialization !== "view" &&
    normalizedMaterialization !== "incremental" &&
    normalizedMaterialization !== "distributed_table" &&
    normalizedMaterialization !== "distributed_incremental"
  ) {
    throw new DbtError(`Model ${node.name} uses an enforced contract with unsupported materialization ${JSON.stringify(materialized)}`, {
      code: "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION",
    });
  }
  if (normalizedMaterialization === "incremental" || normalizedMaterialization === "distributed_incremental") {
    const schemaChange = node.config.onSchemaChange ?? node.config.on_schema_change;
    if (schemaChange !== "append_new_columns" && schemaChange !== "fail") {
      throw new DbtError(`Incremental model ${node.name} has an enforced contract and must set on_schema_change to append_new_columns or fail`, {
        code: "INVALID_MODEL_CONTRACT",
      });
    }
  }
  contractColumns(node);
}

export function enforcedModelContract(node: DbtNode): DbtModelContract | undefined {
  if (!hasEnforcedModelContract(node.config)) return undefined;
  const contract = contractConfig(node.config);
  return {
    aliasTypes: contract.alias_types !== false,
    columns: node.columns.map((column) => ({
      name: column.name,
      dataType: column.dataType ?? "",
      ...(column.codec === undefined ? {} : { codec: column.codec }),
      ...(column.ttl === undefined ? {} : { ttl: column.ttl }),
      ...(column.constraints ? { constraints: column.constraints } : {}),
    })),
    ...(node.constraints ? { constraints: node.constraints } : {}),
  };
}

function contractType(type: string, adapterType: string, aliasTypes: boolean): string {
  const normalized = type.trim().toLowerCase();
  if (aliasTypes && normalized === "string") {
    if (adapterType === "postgres") return "text";
    if (adapterType === "duckdb") return "varchar";
    if (adapterType === "exasol") return "VARCHAR(2000000)";
  }
  return type.trim();
}

type ContractRenderer = Pick<DbtAdapter, "type" | "quote" | "renderRelation" | "getModelConstraintSupport" | "supportsModelConstraints">;

function constraintPrefix(adapter: ContractRenderer, constraint: DbtConstraint): string {
  if (adapter.type === "bigquery" && (constraint.type === "not_null" || constraint.type === "primary_key")) return "";
  return typeof constraint.name === "string" && constraint.name.trim() ? `CONSTRAINT ${adapter.quote(constraint.name.trim())} ` : "";
}

function constraintSupport(adapter: ContractRenderer, constraintType: string, materialized: string): DbtModelConstraintSupport {
  if (materialized.toLowerCase() === "view") return "unsupported";
  if (adapter.getModelConstraintSupport) return adapter.getModelConstraintSupport(constraintType);
  return adapter.supportsModelConstraints === true ? "enforced" : "unsupported";
}

function warnConstraintSupport(adapter: DbtAdapter, node: DbtNode, materialized: string): void {
  const constraints = [...(node.constraints ?? []), ...node.columns.flatMap((column) => column.constraints ?? [])];
  for (const constraint of constraints) {
    const support = constraintSupport(adapter, constraint.type, materialized);
    if (support === "unsupported" && constraint.warn_unsupported !== false) {
      const message = `${constraint.type} constraint on ${node.name} is not supported by ${adapter.type} and will be skipped`;
      emitDbtWarning("ConstraintNotSupported", message, `WARNING ${message}`);
    } else if (support === "unenforced" && constraint.warn_unenforced !== false) {
      const message = `${constraint.type} constraint on ${node.name} is recorded by ${adapter.type} but not enforced`;
      emitDbtWarning("ConstraintNotEnforced", message, `WARNING ${message}`);
    }
  }
}

function constraintColumns(constraint: DbtConstraint, fallback?: string): string[] {
  return constraint.columns?.filter((column) => typeof column === "string" && column.length > 0) ?? (fallback ? [fallback] : []);
}

function constraintToColumns(constraint: DbtConstraint): string[] {
  if (Array.isArray(constraint.toColumns)) return constraint.toColumns;
  return Array.isArray(constraint.to_columns) ? constraint.to_columns.filter((column): column is string => typeof column === "string") : [];
}

function renderConstraint(adapter: ContractRenderer, constraint: DbtConstraint, columnName?: string): string | undefined {
  const support = constraintSupport(adapter, constraint.type, "table");
  if (support === "unsupported") return undefined;
  const prefix = constraintPrefix(adapter, constraint);
  const unenforced = support === "unenforced" ? " NOT ENFORCED" : "";
  if (columnName && constraint.columns !== undefined) {
    throw new DbtError("Column-level constraints cannot declare columns", { code: "INVALID_MODEL_CONSTRAINT" });
  }
  const columns = constraintColumns(constraint, columnName);
  switch (constraint.type) {
    case "not_null":
      if (columnName) return `${prefix}NOT NULL`;
      if (columns.length === 0) throw new DbtError("A model-level not_null constraint requires columns", { code: "INVALID_MODEL_CONSTRAINT" });
      return `${prefix}CHECK (${columns.map((column) => `${adapter.quote(column)} IS NOT NULL`).join(" AND ")})`;
    case "unique":
    case "primary_key": {
      if (columnName && (constraint.columns === undefined || constraint.columns.length === 0))
        return `${prefix}${constraint.type === "unique" ? "UNIQUE" : "PRIMARY KEY"}${unenforced}`;
      if (columns.length === 0) throw new DbtError(`A ${constraint.type} constraint requires columns`, { code: "INVALID_MODEL_CONSTRAINT" });
      return `${prefix}${constraint.type === "unique" ? "UNIQUE" : "PRIMARY KEY"} (${columns.map((column) => adapter.quote(column)).join(", ")})${unenforced}`;
    }
    case "foreign_key": {
      if (!constraint.toRelation)
        throw new DbtError("A foreign_key constraint must resolve to a model or source relation", { code: "INVALID_CONSTRAINT_REFERENCE" });
      const localColumns = columnName ? [columnName] : columns;
      if (localColumns.length === 0) throw new DbtError("A foreign_key constraint requires columns", { code: "INVALID_MODEL_CONSTRAINT" });
      const targetColumns = constraintToColumns(constraint);
      if (targetColumns.length > 0 && targetColumns.length !== localColumns.length) {
        throw new DbtError("A foreign_key constraint must declare the same number of local and referenced columns", { code: "INVALID_MODEL_CONSTRAINT" });
      }
      const references = `${adapter.renderRelation(constraint.toRelation)}${targetColumns.length > 0 ? ` (${targetColumns.map((column) => adapter.quote(column)).join(", ")})` : ""}`;
      if (columnName && localColumns.length === 1) return `${prefix}REFERENCES ${references}${unenforced}`;
      return `${prefix}FOREIGN KEY (${localColumns.map((column) => adapter.quote(column)).join(", ")}) REFERENCES ${references}${unenforced}`;
    }
    case "check": {
      if (typeof constraint.expression !== "string" || !constraint.expression.trim())
        throw new DbtError("A check constraint requires an expression", { code: "INVALID_MODEL_CONSTRAINT" });
      return `${prefix}CHECK (${constraint.expression})`;
    }
    case "custom": {
      if (typeof constraint.expression !== "string" || !constraint.expression.trim())
        throw new DbtError("A custom constraint requires an expression", { code: "INVALID_MODEL_CONSTRAINT" });
      return `${prefix}${constraint.expression}`;
    }
    default:
      throw new DbtError(`Constraint type ${JSON.stringify(constraint.type)} is not supported by the ${adapter.type} adapter`, {
        code: "UNSUPPORTED_MODEL_CONSTRAINT",
      });
  }
}

export function renderContractTableSchema(adapter: ContractRenderer, contract: DbtModelContract): string {
  const modelNotNullColumns =
    adapter.type === "bigquery" || adapter.type === "exasol"
      ? new Set((contract.constraints ?? []).filter((constraint) => constraint.type === "not_null").flatMap((constraint) => constraintColumns(constraint)))
      : new Set<string>();
  const columnDefinitions = contract.columns.map((column) => {
    if (!column.dataType.trim()) throw new DbtError(`Contract column ${JSON.stringify(column.name)} is missing data_type`, { code: "INVALID_MODEL_CONTRACT" });
    let definition = `${adapter.quote(column.name)} ${contractType(column.dataType, adapter.type, contract.aliasTypes)}`;
    if (adapter.type === "clickhouse") {
      if (column.codec !== undefined) {
        if (!column.codec.trim())
          throw new DbtError(`Contract column ${JSON.stringify(column.name)} codec must be a non-empty expression`, { code: "INVALID_MODEL_CONTRACT" });
        definition += ` CODEC(${column.codec.trim()})`;
      }
      if (column.ttl !== undefined) {
        if (!column.ttl.trim())
          throw new DbtError(`Contract column ${JSON.stringify(column.name)} ttl must be a non-empty expression`, { code: "INVALID_MODEL_CONTRACT" });
        definition += ` TTL ${column.ttl.trim()}`;
      }
    }
    const constraints = [...(column.constraints ?? []), ...(modelNotNullColumns.has(column.name) ? [{ type: "not_null" }] : [])]
      .map((constraint) => renderConstraint(adapter, constraint, column.name))
      .filter((value): value is string => value !== undefined);
    return [definition, ...constraints].join(" ");
  });
  const modelConstraints = (contract.constraints ?? [])
    .filter((constraint) => !(["bigquery", "exasol"].includes(adapter.type) && constraint.type === "not_null"))
    .map((constraint) => renderConstraint(adapter, constraint))
    .filter((value): value is string => value !== undefined);
  return [...columnDefinitions, ...modelConstraints].join(",\n");
}

function canonicalType(type: string, adapterType: string, aliasTypes: boolean, contractType = false): string {
  let normalized = type.trim().toLowerCase().replace(/\s+/g, " ");
  normalized = normalized
    .replace(/\([^()]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (normalized === "string") {
    if (contractType && !aliasTypes) return normalized;
    if (adapterType === "postgres") normalized = "text";
    else if (adapterType === "duckdb") normalized = "varchar";
    else if (adapterType === "exasol") normalized = "varchar";
  }

  const commonAliases: Record<string, string> = {
    bool: "boolean",
    int: "integer",
    int2: "smallint",
    int4: "integer",
    int8: "bigint",
    float4: "real",
    float8: "double precision",
    decimal: "numeric",
  };
  normalized = commonAliases[normalized] ?? normalized;

  if (adapterType === "exasol") {
    const exasolAliases: Record<string, string> = {
      integer: "decimal",
      bigint: "decimal",
      smallint: "decimal",
      tinyint: "decimal",
      double: "double precision",
      float: "double precision",
      numeric: "decimal",
      "character varying": "varchar",
      "timestamp without time zone": "timestamp",
    };
    normalized = exasolAliases[normalized] ?? normalized;
  }

  if (adapterType === "postgres") {
    const postgresAliases: Record<string, string> = {
      float: "double precision",
      "character varying": "varchar",
      "timestamp without time zone": "timestamp",
      "timestamp with time zone": "timestamptz",
    };
    return postgresAliases[normalized] ?? normalized;
  }

  if (adapterType === "duckdb") {
    const duckDbAliases: Record<string, string> = {
      text: "varchar",
      "character varying": "varchar",
      float: "real",
      double: "double precision",
    };
    return duckDbAliases[normalized] ?? normalized;
  }
  return normalized;
}

function contractColumns(node: DbtNode): ColumnProperty[] {
  if (node.columns.length === 0) {
    throw new DbtError(`Model ${node.name} has an enforced contract but declares no columns`, { code: "INVALID_MODEL_CONTRACT" });
  }
  const names = new Set<string>();
  for (const column of node.columns) {
    const normalizedName = column.name.toLowerCase();
    if (names.has(normalizedName)) {
      throw new DbtError(`Model ${node.name} declares column ${JSON.stringify(column.name)} more than once in its contract`, {
        code: "INVALID_MODEL_CONTRACT",
      });
    }
    names.add(normalizedName);
    if (!column.dataType?.trim()) {
      throw new DbtError(`Model ${node.name} contract column ${JSON.stringify(column.name)} is missing data_type`, { code: "INVALID_MODEL_CONTRACT" });
    }
  }
  const columnPrimaryKeys = node.columns.flatMap((column) => (column.constraints ?? []).filter((constraint) => constraint.type === "primary_key"));
  if (columnPrimaryKeys.length > 1) {
    throw new DbtError(`Model ${node.name} must declare a composite primary_key at the model level`, { code: "INVALID_MODEL_CONSTRAINT" });
  }
  for (const constraint of node.constraints ?? []) {
    if (["not_null", "unique", "primary_key", "foreign_key"].includes(constraint.type) && (!constraint.columns || constraint.columns.length === 0)) {
      throw new DbtError(`Model-level ${constraint.type} constraint on ${node.name} requires columns`, { code: "INVALID_MODEL_CONSTRAINT" });
    }
    const constraintColumns = constraint.columns ?? [];
    const seenColumns = new Set<string>();
    for (const name of constraintColumns) {
      const normalizedName = name.toLowerCase();
      if (!names.has(normalizedName)) {
        throw new DbtError(`Model-level ${constraint.type} constraint on ${node.name} references unknown column ${JSON.stringify(name)}`, {
          code: "INVALID_MODEL_CONSTRAINT",
        });
      }
      if (seenColumns.has(normalizedName)) {
        throw new DbtError(`Model-level ${constraint.type} constraint on ${node.name} repeats column ${JSON.stringify(name)}`, {
          code: "INVALID_MODEL_CONSTRAINT",
        });
      }
      seenColumns.add(normalizedName);
    }
  }
  return node.columns;
}

function stripTrailingSemicolons(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "");
}

export async function prepareModelSqlForContract(options: {
  adapter: DbtAdapter;
  node: DbtNode;
  relation: RelationParts;
  sql: string;
  sqlHeader?: string;
  materialized: string;
  fullRefresh?: boolean;
}): Promise<string> {
  const { adapter, node } = options;
  if (!hasEnforcedModelContract(node.config)) return options.sql;
  validateModelContractConfiguration(node, options.materialized, adapter.type);
  warnConstraintSupport(adapter, node, options.materialized);
  const columns = contractColumns(node);
  const query = stripTrailingSemicolons(adapter.getModelContractQuery?.(options.materialized, options.sql) ?? options.sql);
  if (typeof adapter.getColumnsInQuery !== "function") {
    throw new DbtError(`Adapter ${adapter.type} cannot inspect query columns required by enforced model contracts`, {
      code: "UNSUPPORTED_MODEL_CONTRACT_ADAPTER",
    });
  }
  const queryColumns = await adapter.getColumnsInQuery(query, options.sqlHeader);
  const actualByName = new Map<string, (typeof queryColumns)[number]>();
  for (const column of queryColumns) {
    const key = column.name.toLowerCase();
    if (actualByName.has(key)) {
      throw new DbtError(`Model ${node.name} query returns duplicate column names and cannot satisfy its enforced contract`, {
        code: "MODEL_CONTRACT_MISMATCH",
      });
    }
    actualByName.set(key, column);
  }

  const expectedNames = new Set(columns.map((column) => column.name.toLowerCase()));
  const missing = columns.filter((column) => !actualByName.has(column.name.toLowerCase())).map((column) => column.name);
  const unexpected = queryColumns.filter((column) => !expectedNames.has(column.name.toLowerCase())).map((column) => column.name);
  if (missing.length > 0 || unexpected.length > 0) {
    throw new DbtError(
      `Model ${node.name} query does not match its enforced contract. Missing columns: ${missing.length ? missing.join(", ") : "none"}. Unexpected columns: ${unexpected.length ? unexpected.join(", ") : "none"}.`,
      { code: "MODEL_CONTRACT_MISMATCH" },
    );
  }

  const contract = contractConfig(node.config);
  const aliasTypes = contract.alias_types !== false;
  const mismatches = columns.flatMap((column) => {
    const actual = actualByName.get(column.name.toLowerCase());
    if (!actual || canonicalType(column.dataType ?? "", adapter.type, aliasTypes, true) === canonicalType(actual.type, adapter.type, aliasTypes)) return [];
    return [`${column.name}: expected ${column.dataType}, got ${actual.type}`];
  });
  if (mismatches.length > 0) {
    throw new DbtError(`Model ${node.name} query does not match its enforced contract data types: ${mismatches.join("; ")}`, {
      code: "MODEL_CONTRACT_MISMATCH",
    });
  }

  if (options.materialized.toLowerCase() === "incremental" && !options.fullRefresh && (await adapter.relationExists(options.relation))) {
    if (adapter.supportsIncrementalContracts !== true) {
      throw new DbtError(`Adapter ${adapter.type} does not support enforced contracts on existing incremental models`, {
        code: "UNSUPPORTED_MODEL_CONTRACT_ADAPTER",
      });
    }
    const targetColumns = await adapter.getColumnsInRelation(options.relation);
    const targetNames = new Set(targetColumns.map((column) => column.name));
    const expectedNames = new Set(columns.map((column) => column.name));
    const unexpectedTarget = targetColumns.filter((column) => !expectedNames.has(column.name)).map((column) => column.name);
    const missingTarget = columns.filter((column) => !targetNames.has(column.name)).map((column) => column.name);
    const changedTargetTypes = columns.flatMap((column) => {
      const target = targetColumns.find((entry) => entry.name === column.name);
      const source = actualByName.get(column.name.toLowerCase());
      if (!target || !source || canonicalType(target.type, adapter.type, aliasTypes) === canonicalType(source.type, adapter.type, aliasTypes)) return [];
      return [`${column.name}: target is ${target.type}, query is ${source.type}`];
    });
    const schemaChange = node.config.onSchemaChange ?? node.config.on_schema_change;
    const constrainedMissing = missingTarget.filter((name) => {
      const columnConstraint = columns.find((column) => column.name === name)?.constraints?.length;
      const modelConstraint = (node.constraints ?? []).some((constraint) =>
        constraint.columns?.some((columnName) => columnName.toLowerCase() === name.toLowerCase()),
      );
      return columnConstraint || modelConstraint;
    });
    if (constrainedMissing.length > 0 && schemaChange === "append_new_columns") {
      throw new DbtError(
        `Existing incremental model ${node.name} adds constrained columns ${constrainedMissing.join(", ")}; run with --full-refresh to create the columns with their declared constraints`,
        { code: "CONTRACT_CONSTRAINT_REQUIRES_FULL_REFRESH" },
      );
    }
    if (unexpectedTarget.length > 0 || changedTargetTypes.length > 0 || (missingTarget.length > 0 && schemaChange === "fail")) {
      throw new DbtError(
        `Existing incremental model ${node.name} does not match its enforced contract. Missing columns: ${missingTarget.length ? missingTarget.join(", ") : "none"}. Unexpected columns: ${unexpectedTarget.length ? unexpectedTarget.join(", ") : "none"}. Type differences: ${changedTargetTypes.length ? changedTargetTypes.join("; ") : "none"}.`,
        { code: "MODEL_CONTRACT_MISMATCH" },
      );
    }
  }

  const projection = columns
    .map((column) => {
      const actual = actualByName.get(column.name.toLowerCase());
      if (!actual) return "";
      return `${adapter.quote(actual.name)} AS ${adapter.quote(column.name)}`;
    })
    .join(", ");
  return `SELECT ${projection} FROM (\n${query}\n) AS ${adapter.quote("__dbt_contract_source")}`;
}
