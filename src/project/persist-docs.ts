import { DbtError } from "../core/errors.js";
import { emitDbtWarning } from "../core/warnings.js";
import type { DbtAdapter, DbtNode, DbtProjectConfig, DbtRelationMetadata, RelationParts } from "../core/types.js";

type RelationDdlType = "TABLE" | "VIEW" | "MATERIALIZED VIEW" | "MACRO TABLE";

const supportedAdapters = new Set([
  "bigquery",
  "clickhouse",
  "databricks",
  "duckdb",
  "exasol",
  "postgres",
  "redshift",
  "snowflake",
  "spark",
  "trino",
  "starburst",
]);

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function relationDdlType(metadata: DbtRelationMetadata): RelationDdlType {
  if (metadata.type.toLowerCase() === "table_function") return "MACRO TABLE";
  const type = metadata.type.toLowerCase().replaceAll("_", " ");
  if (type.includes("materialized") && type.includes("view")) return "MATERIALIZED VIEW";
  if (type.includes("view")) return "VIEW";
  return "TABLE";
}

function unsupported(node: DbtNode, adapter: DbtAdapter, detail: string): DbtError {
  return new DbtError(`persist_docs for ${node.resourceType} ${node.name} is not supported by ${adapter.type}: ${detail}`, {
    code: "UNSUPPORTED_PERSIST_DOCS",
    filePath: node.originalFilePath,
  });
}

function relationCommentSql(options: { adapter: DbtAdapter; relation: string; relationType: RelationDdlType; description: string }): string {
  const { adapter, relation, relationType, description } = options;
  const comment = sqlString(description);
  if (adapter.type === "duckdb" && relationType === "MACRO TABLE") return `COMMENT ON MACRO TABLE ${relation} IS ${comment}`;
  if (adapter.type === "clickhouse") return `ALTER TABLE ${relation} MODIFY COMMENT ${comment}`;
  if (adapter.type === "bigquery") return `ALTER ${relationType} ${relation} SET OPTIONS (description = ${comment})`;
  if (adapter.type === "databricks") return `COMMENT ON TABLE ${relation} IS ${comment}`;
  if (adapter.type === "spark" && relationType === "VIEW") {
    return `ALTER VIEW ${relation} SET TBLPROPERTIES ('comment' = ${comment})`;
  }
  if (adapter.type === "redshift" && relationType === "MATERIALIZED VIEW") {
    return `COMMENT ON TABLE ${relation} IS ${comment}`;
  }
  return `COMMENT ON ${relationType} ${relation} IS ${comment}`;
}

function columnCommentSql(options: { adapter: DbtAdapter; relation: string; relationType: RelationDdlType; columnName: string; description: string }): string {
  const { adapter, relation, relationType, columnName, description } = options;
  const column = adapter.quote(columnName);
  const comment = sqlString(description);
  if (adapter.type === "clickhouse") return `ALTER TABLE ${relation} COMMENT COLUMN ${column} ${comment}`;
  if (adapter.type === "exasol") return `COMMENT ON TABLE ${relation} (${column} IS ${comment})`;
  if (adapter.type === "bigquery") {
    const objectType = relationType === "MATERIALIZED VIEW" ? "TABLE" : relationType;
    return `ALTER ${objectType} ${relation} ALTER COLUMN ${column} SET OPTIONS (description = ${comment})`;
  }
  if (adapter.type === "spark") return `ALTER TABLE ${relation} ALTER COLUMN ${column} COMMENT ${comment}`;
  return `COMMENT ON COLUMN ${relation}.${column} IS ${comment}`;
}

export async function persistResourceDocs(options: {
  adapter: DbtAdapter;
  node: DbtNode;
  relation: RelationParts;
  project: Pick<DbtProjectConfig, "name" | "version" | "raw">;
}): Promise<void> {
  const { adapter, node, relation, project } = options;
  const projectFlags =
    typeof project.raw.flags === "object" && project.raw.flags !== null && !Array.isArray(project.raw.flags)
      ? (project.raw.flags as Record<string, unknown>)
      : {};
  const persistRelationEnabled = node.config.persistDocs?.relation === true;
  const persistColumnsEnabled = node.config.persistDocs?.columns === true;
  if (adapter.type === "athena" && (persistRelationEnabled || persistColumnsEnabled) && adapter.persistResourceDocs) {
    const missingColumns = await adapter.persistResourceDocs({ node, relation, project });
    const relationName = adapter.renderRelation(relation);
    for (const columnName of missingColumns) {
      const message = `persist_docs skipped missing column ${JSON.stringify(columnName)} on ${relationName} (${node.name})`;
      emitDbtWarning("PersistDocsMissingColumn", message, `WARNING ${message}`);
    }
    return;
  }
  const persistRelation =
    node.config.persistDocs?.relation === true &&
    node.description.trim().length > 0 &&
    !(adapter.type === "bigquery" && projectFlags.bigquery_noop_alter_relation_comment === true);
  const documentedColumns =
    node.config.persistDocs?.columns === true
      ? node.columns.filter((column) => typeof column.description === "string" && column.description.trim().length > 0)
      : [];
  if (!persistRelation && documentedColumns.length === 0) return;
  if (!supportedAdapters.has(adapter.type)) throw unsupported(node, adapter, "no comment DDL is defined for this adapter");

  const relationName = adapter.renderRelation(relation);
  const metadata = await adapter.getRelationMetadata(relation);
  if (!metadata) {
    throw new DbtError(`Cannot persist documentation for ${node.resourceType} ${node.name}: relation ${relationName} does not exist`, {
      code: "PERSIST_DOCS_RELATION_NOT_FOUND",
      filePath: node.originalFilePath,
    });
  }
  const objectType = relationDdlType(metadata);

  if (documentedColumns.length > 0 && adapter.type === "bigquery" && objectType === "MATERIALIZED VIEW") {
    throw unsupported(node, adapter, "BigQuery does not expose column description updates for materialized views");
  }
  if (documentedColumns.length > 0 && adapter.type === "spark" && objectType !== "TABLE") {
    throw unsupported(node, adapter, "Spark column comments require a table; views do not support column comments");
  }
  if (documentedColumns.length > 0 && adapter.type === "duckdb" && objectType === "MACRO TABLE") {
    throw unsupported(node, adapter, "DuckDB table macros do not expose column comments");
  }

  if (persistRelation && !(adapter.type === "bigquery" && objectType === "MATERIALIZED VIEW") && !(adapter.type === "exasol" && objectType === "VIEW")) {
    await adapter.execute(relationCommentSql({ adapter, relation: relationName, relationType: objectType, description: node.description }));
  }

  if (documentedColumns.length === 0) return;
  if (adapter.type === "exasol" && objectType === "VIEW") return;

  const existingColumns = await adapter.getColumnsInRelation(relation);
  for (const column of documentedColumns) {
    const actual = existingColumns.find((candidate) =>
      column.quote ? candidate.name === column.name : candidate.name.toLowerCase() === column.name.toLowerCase(),
    );
    if (!actual) {
      const message = `persist_docs skipped missing column ${JSON.stringify(column.name)} on ${relationName} (${node.name})`;
      emitDbtWarning("PersistDocsMissingColumn", message, `WARNING ${message}`);
      continue;
    }
    await adapter.execute(
      columnCommentSql({
        adapter,
        relation: relationName,
        relationType: objectType,
        columnName: actual.name,
        description: column.description ?? "",
      }),
    );
  }
}
