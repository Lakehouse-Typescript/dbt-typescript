import { DbtError } from "../core/errors.js";
import type { DbtAdapter, DbtNode, DbtProfile, QueryResult, RelationParts } from "../core/types.js";
import { mergeGrantsConfig, type GrantsConfig } from "./grants-config.js";

const supportedAdapters = new Set(["bigquery", "clickhouse", "databricks", "exasol", "postgres", "redshift", "snowflake", "spark", "trino", "starburst"]);
const trinoAdapters = new Set(["trino", "starburst"]);

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function doubleQuotedString(value: string): string {
  return `"${value.replaceAll('"', '\\"')}"`;
}

function unsupported(node: DbtNode, adapter: DbtAdapter): DbtError {
  return new DbtError(`grants are not supported by the ${adapter.type} adapter for ${node.resourceType} ${node.name}`, {
    code: "UNSUPPORTED_GRANTS",
    filePath: node.originalFilePath,
  });
}

function resultValue(result: QueryResult, row: unknown[], ...names: string[]): string | undefined {
  const index = result.columns.findIndex((column) => names.some((name) => column.toLowerCase() === name.toLowerCase()));
  const value = index >= 0 ? row[index] : undefined;
  return value === null || value === undefined ? undefined : String(value);
}

function normalizedRelationType(type: string): "TABLE" | "VIEW" | "MATERIALIZED VIEW" {
  const normalized = type.toLowerCase().replaceAll("_", " ");
  if (normalized.includes("materialized") && normalized.includes("view")) return "MATERIALIZED VIEW";
  return normalized.includes("view") ? "VIEW" : "TABLE";
}

function literalRelation(parts: RelationParts): string {
  return [parts.database, parts.schema, parts.identifier].filter((part): part is string => typeof part === "string" && part.length > 0).join(".");
}

function relationTypeSql(adapter: DbtAdapter, relationType: "TABLE" | "VIEW" | "MATERIALIZED VIEW"): string {
  if (adapter.type === "bigquery" && relationType === "MATERIALIZED VIEW") return "TABLE";
  if ((adapter.type === "databricks" || adapter.type === "redshift") && relationType === "MATERIALIZED VIEW") return "TABLE";
  return relationType;
}

function showGrantsSql(options: {
  adapter: DbtAdapter;
  profile: DbtProfile;
  relation: RelationParts;
  relationType: "TABLE" | "VIEW" | "MATERIALIZED VIEW";
}): string {
  const { adapter, profile, relation, relationType } = options;
  const relationName = adapter.renderRelation(relation);
  if (adapter.type === "postgres") {
    return `SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE grantor = CURRENT_ROLE AND grantee <> CURRENT_ROLE AND table_schema = ${sqlString(relation.schema ?? profile.schema)} AND table_name = ${sqlString(relation.identifier)}`;
  }
  if (adapter.type === "bigquery") {
    const project = relation.database ?? profile.database;
    const dataset = relation.schema ?? profile.schema;
    const location = typeof profile.target.location === "string" ? profile.target.location.trim() : "";
    if (!project || !dataset) {
      throw new DbtError(`BigQuery grants require a project and dataset for ${adapter.renderRelation(relation)}`, { code: "INVALID_GRANTS_RELATION" });
    }
    if (!location) {
      throw new DbtError(`BigQuery grants require the target location to query object privileges for ${adapter.renderRelation(relation)}`, {
        code: "BIGQUERY_GRANTS_LOCATION_REQUIRED",
      });
    }
    const region = location.toLowerCase().startsWith("region-") ? location.toLowerCase() : `region-${location.toLowerCase()}`;
    return `SELECT privilege_type, grantee FROM ${adapter.quote(project)}.${adapter.quote(region)}.INFORMATION_SCHEMA.OBJECT_PRIVILEGES WHERE object_schema = ${sqlString(dataset)} AND object_name = ${sqlString(relation.identifier)}`;
  }
  if (adapter.type === "clickhouse") {
    const database = relation.schema ?? relation.database ?? profile.schema;
    return `SELECT toString(access_type) AS privilege, ifNull(user_name, role_name) AS grantee FROM system.grants WHERE database = ${sqlString(database)} AND table = ${sqlString(relation.identifier)} AND (column IS NULL OR column = '')`;
  }
  if (adapter.type === "exasol") {
    return `SELECT privilege, grantee FROM sys.exa_all_obj_privs WHERE UPPER(object_schema) = UPPER(${sqlString(relation.schema ?? profile.schema)}) AND UPPER(object_name) = UPPER(${sqlString(relation.identifier)})`;
  }
  if (adapter.type === "databricks") {
    return `SHOW GRANTS ON ${relationTypeSql(adapter, relationType)} ${relationName}`;
  }
  if (adapter.type === "spark") return `SHOW GRANTS ON ${relationName}`;
  if (trinoAdapters.has(adapter.type)) {
    const catalog = relation.database ?? profile.database;
    if (!catalog) throw new DbtError(`Trino grants require a catalog for ${adapter.renderRelation(relation)}`, { code: "INVALID_GRANTS_RELATION" });
    return `SELECT grantee, LOWER(privilege_type) AS privilege_type FROM ${adapter.quote(catalog)}.information_schema.table_privileges WHERE LOWER(table_catalog) = LOWER(${sqlString(catalog)}) AND LOWER(table_schema) = LOWER(${sqlString(relation.schema ?? profile.schema)}) AND LOWER(table_name) = LOWER(${sqlString(relation.identifier)})`;
  }
  if (adapter.type === "redshift") {
    return `SHOW GRANTS ON TABLE ${relationName}`;
  }
  if (adapter.type === "snowflake") {
    return `SHOW GRANTS ON ${relationType} ${relationName}`;
  }
  throw new DbtError(`No grants query is defined for the ${adapter.type} adapter`, { code: "UNSUPPORTED_GRANTS" });
}

function databricksObjectMatches(value: string | undefined, relation: RelationParts): boolean {
  if (!value) return false;
  const unquote = (part: string): string => part.replace(/^[`"']|[`"']$/g, "");
  const candidate = value.split(".").map(unquote).join(".").toLowerCase();
  return [
    literalRelation(relation),
    [relation.schema, relation.identifier].filter((part): part is string => typeof part === "string" && part.length > 0).join("."),
    relation.identifier,
  ].some((expected) => expected.length > 0 && candidate === expected.toLowerCase());
}

function standardizeGrants(options: { adapter: DbtAdapter; relation: RelationParts; result: QueryResult }): GrantsConfig {
  const { adapter, relation, result } = options;
  const grants: GrantsConfig = {};
  for (const row of result.rows) {
    let privilege: string | undefined;
    let grantee: string | undefined;
    if (adapter.type === "postgres") {
      privilege = resultValue(result, row, "privilege_type");
      grantee = resultValue(result, row, "grantee");
    } else if (adapter.type === "bigquery") {
      privilege = resultValue(result, row, "privilege_type");
      grantee = resultValue(result, row, "grantee");
    } else if (adapter.type === "clickhouse") {
      privilege = resultValue(result, row, "privilege");
      grantee = resultValue(result, row, "grantee");
    } else if (adapter.type === "exasol") {
      privilege = resultValue(result, row, "privilege");
      grantee = resultValue(result, row, "grantee");
    } else if (adapter.type === "databricks") {
      const objectKey = resultValue(result, row, "objectKey");
      if (!databricksObjectMatches(objectKey, relation)) continue;
      privilege = resultValue(result, row, "actionType");
      grantee = resultValue(result, row, "principal");
    } else if (adapter.type === "spark") {
      if (resultValue(result, row, "objectType")?.toUpperCase() !== "TABLE") continue;
      privilege = resultValue(result, row, "actionType");
      if (privilege?.toUpperCase() === "OWN") continue;
      grantee = resultValue(result, row, "principal");
    } else if (trinoAdapters.has(adapter.type)) {
      privilege = resultValue(result, row, "privilege_type");
      grantee = resultValue(result, row, "grantee");
    } else if (adapter.type === "redshift") {
      privilege = resultValue(result, row, "privilege_type");
      const identity = resultValue(result, row, "identity_name");
      const identityType = resultValue(result, row, "identity_type")?.toLowerCase();
      if (identity && identityType === "group") grantee = `group:${identity}`;
      else if (identity && identityType === "role") grantee = `role:${identity}`;
      else if (identity && identityType === "user") grantee = identity;
      else if (identityType === "public") grantee = "PUBLIC";
    } else if (adapter.type === "snowflake") {
      const grantedTo = resultValue(result, row, "granted_to");
      if (grantedTo?.toUpperCase() !== "ROLE") continue;
      privilege = resultValue(result, row, "privilege");
      grantee = resultValue(result, row, "grantee_name");
      if (privilege?.toUpperCase() === "OWNERSHIP") continue;
    }
    if (!privilege || !grantee) continue;
    const current = grants[privilege] ?? [];
    if (!current.includes(grantee)) grants[privilege] = [...current, grantee];
  }
  return grants;
}

function privilegeKey(adapter: DbtAdapter, privilege: string): string {
  return adapter.type === "bigquery" ? privilege : privilege.toUpperCase();
}

function canonicalizeGrants(adapter: DbtAdapter, grants: GrantsConfig): Map<string, { privilege: string; grantees: Set<string> }> {
  const canonical = new Map<string, { privilege: string; grantees: Set<string> }>();
  for (const [privilege, grantees] of Object.entries(grants)) {
    const key = privilegeKey(adapter, privilege);
    let entry = canonical.get(key);
    if (!entry) {
      entry = { privilege, grantees: new Set() };
      canonical.set(key, entry);
    }
    for (const grantee of grantees) {
      const canonicalGrantee =
        adapter.type === "redshift"
          ? normalizedRedshiftGrantee(grantee)
          : adapter.type === "exasol"
            ? grantee.toUpperCase()
            : adapter.type === "postgres" && grantee.toUpperCase() === "PUBLIC"
              ? "PUBLIC"
              : grantee;
      entry.grantees.add(canonicalGrantee);
    }
  }
  return canonical;
}

function normalizedRedshiftGrantee(grantee: string): string {
  if (/^(?:user):/i.test(grantee)) return grantee.slice(grantee.indexOf(":") + 1);
  if (/^(?:group|role):/i.test(grantee)) return `${grantee.slice(0, grantee.indexOf(":")).toLowerCase()}:${grantee.slice(grantee.indexOf(":") + 1)}`;
  return grantee.toUpperCase() === "PUBLIC" ? "PUBLIC" : grantee;
}

function formatGrantee(adapter: DbtAdapter, grantee: string): string {
  if (adapter.type === "bigquery") return doubleQuotedString(grantee);
  if (adapter.type === "exasol") return grantee.toUpperCase() === "PUBLIC" ? "PUBLIC" : adapter.quote(grantee.toUpperCase());
  if (adapter.type === "redshift") {
    if (grantee.toUpperCase() === "PUBLIC") return "PUBLIC";
    const prefix = /^(group|role|user):/i.exec(grantee)?.[1]?.toUpperCase();
    const identifier = prefix ? grantee.slice(grantee.indexOf(":") + 1) : grantee;
    return `${prefix && prefix !== "USER" ? `${prefix} ` : ""}${adapter.quote(identifier)}`;
  }
  if (adapter.type === "postgres" && grantee.toUpperCase() === "PUBLIC") return "PUBLIC";
  return adapter.quote(grantee);
}

function dclSql(options: {
  adapter: DbtAdapter;
  relation: RelationParts;
  relationType: "TABLE" | "VIEW" | "MATERIALIZED VIEW";
  privilege: string;
  grantees: string[];
  revoke: boolean;
}): string {
  const { adapter, relation, relationType, privilege, grantees, revoke } = options;
  const relationName = adapter.renderRelation(relation);
  const action = revoke ? "REVOKE" : "GRANT";
  const granteeClause = grantees.map((grantee) => formatGrantee(adapter, grantee)).join(", ");
  if (adapter.type === "bigquery") {
    const role = adapter.quote(privilege);
    return `${action} ${role} ON ${relationTypeSql(adapter, relationType)} ${relationName} ${revoke ? "FROM" : "TO"} ${granteeClause}`;
  }
  if (adapter.type === "clickhouse") {
    return `${action} ${privilege} ON ${relationName} ${revoke ? "FROM" : "TO"} ${granteeClause}`;
  }
  if (adapter.type === "databricks") {
    return `${action} ${privilege} ON ${relationTypeSql(adapter, relationType)} ${relationName} ${revoke ? "FROM" : "TO"} ${granteeClause}`;
  }
  if (adapter.type === "spark") {
    return `${action} ${privilege} ON ${relationName} ${revoke ? "FROM" : "TO"} ${granteeClause}`;
  }
  if (adapter.type === "redshift") {
    return `${action} ${privilege} ON ${relationName} ${revoke ? "FROM" : "TO"} ${granteeClause}`;
  }
  if (adapter.type === "exasol") {
    const objectType = relationType === "VIEW" ? "VIEW " : "";
    return `${action} ${privilege} ON ${objectType}${relationName} ${revoke ? "FROM" : "TO"} ${granteeClause}`;
  }
  if (adapter.type === "snowflake") {
    return `${action} ${privilege} ON ${relationType} ${relationName} ${revoke ? "FROM" : "TO"} ${granteeClause}`;
  }
  return `${action} ${privilege} ON TABLE ${relationName} ${revoke ? "FROM" : "TO"} ${granteeClause}`;
}

function dclStatements(options: {
  adapter: DbtAdapter;
  relation: RelationParts;
  relationType: "TABLE" | "VIEW" | "MATERIALIZED VIEW";
  privilege: string;
  grantees: string[];
  revoke: boolean;
}): string[] {
  const groups =
    options.adapter.type === "spark" || trinoAdapters.has(options.adapter.type) ? options.grantees.map((grantee) => [grantee]) : [options.grantees];
  return groups.map((grantees) => dclSql({ ...options, grantees }));
}

export async function applyResourceGrants(options: { adapter: DbtAdapter; profile: DbtProfile; node: DbtNode; relation: RelationParts }): Promise<void> {
  const { adapter, profile, node, relation } = options;
  if (node.config.grants === undefined) return;
  if (!supportedAdapters.has(adapter.type)) throw unsupported(node, adapter);

  const grants = mergeGrantsConfig(undefined, node.config.grants) ?? {};
  if (Object.keys(grants).length === 0) return;
  const metadata = await adapter.getRelationMetadata(relation);
  if (!metadata) {
    throw new DbtError(`Cannot apply grants for ${node.resourceType} ${node.name}: relation ${adapter.renderRelation(relation)} does not exist`, {
      code: "GRANTS_RELATION_NOT_FOUND",
      filePath: node.originalFilePath,
    });
  }
  const relationType = normalizedRelationType(metadata.type);
  const currentResult = await adapter.execute(showGrantsSql({ adapter, profile, relation, relationType }), { fetch: true });
  const desired = canonicalizeGrants(adapter, grants);
  const current = canonicalizeGrants(adapter, standardizeGrants({ adapter, relation, result: currentResult }));
  const privileges = new Set([...current.keys(), ...desired.keys()]);

  for (const key of privileges) {
    const currentEntry = current.get(key);
    const desiredEntry = desired.get(key);
    const toRevoke = currentEntry
      ? [...currentEntry.grantees].filter((grantee) => {
          return !desiredEntry?.grantees.has(grantee);
        })
      : [];
    if (toRevoke.length > 0 && currentEntry) {
      for (const sql of dclStatements({ adapter, relation, relationType, privilege: currentEntry.privilege, grantees: toRevoke, revoke: true })) {
        await adapter.execute(sql);
      }
    }
  }

  for (const [key, desiredEntry] of desired) {
    const currentEntry = current.get(key);
    const toGrant = [...desiredEntry.grantees].filter((grantee) => {
      return !currentEntry?.grantees.has(grantee);
    });
    if (toGrant.length > 0) {
      for (const sql of dclStatements({ adapter, relation, relationType, privilege: desiredEntry.privilege, grantees: toGrant, revoke: false })) {
        await adapter.execute(sql);
      }
    }
  }
}
