import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DbtAdapter, DbtNode, DbtProfile, DbtProject, DbtSourceNode } from "../core/types.js";
import { DBT_VERSION } from "../core/version.js";
import type { DiscoveredProject } from "./discover.js";
import { dbtMetadataEnvs } from "../config/environment.js";
import { projectQuotingPolicyForAdapter } from "../config/project.js";

export interface CatalogArtifact {
  metadata: {
    dbt_schema_version: string;
    dbt_version: string;
    generated_at: string;
    invocation_id: string;
    invocation_started_at: string;
    env: Record<string, string>;
  };
  nodes: Record<string, Record<string, unknown>>;
  sources: Record<string, Record<string, unknown>>;
  errors: string[] | null;
}

function declaredColumns(node: DbtNode | DbtSourceNode): Record<string, { type: string; index: number; name: string; comment: string | null }> {
  return Object.fromEntries(
    node.columns.map((column, index) => [
      column.name,
      {
        type: column.dataType ?? "UNKNOWN",
        index: index + 1,
        name: column.name,
        comment: column.description ?? null,
      },
    ]),
  );
}

async function catalogEntry(
  node: DbtNode | DbtSourceNode,
  profile: DbtProfile | undefined,
  adapter: DbtAdapter | undefined,
  errors: string[],
): Promise<Record<string, unknown>> {
  let columns = declaredColumns(node);
  const tableFunctionHasParameters =
    node.config.materialized === "table_function" &&
    (Array.isArray(node.config.parameters)
      ? node.config.parameters.length > 0
      : typeof node.config.parameters === "string" && node.config.parameters.trim().length > 0);
  if (profile && adapter && !tableFunctionHasParameters) {
    const relationName = node.resourceType === "source" ? node.identifier : node.alias;
    try {
      const describedColumns = await adapter.getColumnsInRelation({
        database: node.database ?? profile.database ?? null,
        schema: node.schema || profile.schema,
        identifier: relationName,
      });
      if (describedColumns.length > 0) {
        columns = Object.fromEntries(
          describedColumns.map((column, index) => [
            column.name,
            {
              type: column.type || "UNKNOWN",
              index: index + 1,
              name: column.name,
              comment: node.columns.find((entry) => entry.name === column.name)?.description ?? null,
            },
          ]),
        );
      } else errors.push(`No warehouse columns were found for ${node.uniqueId}`);
    } catch (error) {
      errors.push(`${node.uniqueId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const configuredMaterialization = String(node.config.materialized ?? (node.resourceType === "seed" ? "table" : "view"));
  const materialization =
    node.resourceType === "source"
      ? "table"
      : configuredMaterialization === "external" || configuredMaterialization === "table_function"
        ? "view"
        : configuredMaterialization;
  return {
    unique_id: node.uniqueId,
    metadata: {
      type: materialization,
      schema: node.schema,
      name: node.resourceType === "source" ? node.identifier : node.alias,
      database: node.database,
      comment: node.description || null,
      owner: null,
    },
    columns,
    stats: {},
  };
}

export async function buildCatalogArtifact(options: {
  project: DbtProject;
  discovered: DiscoveredProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  selectedIds?: ReadonlySet<string>;
  invocationId?: string;
  invocationStartedAt?: Date;
}): Promise<CatalogArtifact> {
  const { discovered, profile, adapter, selectedIds } = options;
  const defaultAdapterType = profile?.defaultAdapterType ?? profile?.adapterType ?? adapter?.type ?? "duckdb";
  adapter?.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(options.project.config, adapter.type, defaultAdapterType));
  const selected = (uniqueId: string): boolean => selectedIds === undefined || selectedIds.has(uniqueId);
  const catalogNodes: Record<string, Record<string, unknown>> = {};
  const catalogSources: Record<string, Record<string, unknown>> = {};
  const errors: string[] = [];
  let connected = false;
  if (profile && adapter) {
    await adapter.connect(profile, discovered.catalogs);
    connected = true;
  }
  try {
    for (const node of discovered.nodes) {
      if (!selected(node.uniqueId) || !["model", "seed", "snapshot"].includes(node.resourceType) || node.config.materialized === "ephemeral") continue;
      catalogNodes[node.uniqueId] = await catalogEntry(node, profile, adapter, errors);
    }
    for (const source of discovered.sources) {
      if (selected(source.uniqueId)) catalogSources[source.uniqueId] = await catalogEntry(source, profile, adapter, errors);
    }
  } finally {
    if (connected) await adapter!.close();
  }
  const generatedAt = new Date().toISOString();
  return {
    metadata: {
      dbt_schema_version: "https://schemas.getdbt.com/dbt/catalog/v1.json",
      dbt_version: DBT_VERSION,
      generated_at: generatedAt,
      invocation_id: options.invocationId ?? process.env.DBT_INVOCATION_ID ?? randomUUID(),
      invocation_started_at: options.invocationStartedAt?.toISOString() ?? generatedAt,
      env: dbtMetadataEnvs(),
    },
    nodes: catalogNodes,
    sources: catalogSources,
    errors: errors.length > 0 ? errors : null,
  };
}

export async function writeCatalogArtifact(project: DbtProject, catalog: CatalogArtifact): Promise<string> {
  const targetDirectory = path.resolve(project.root, project.config.targetPath);
  await mkdir(targetDirectory, { recursive: true });
  const targetPath = path.join(targetDirectory, "catalog.json");
  await writeFile(targetPath, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  return targetPath;
}
